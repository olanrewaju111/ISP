// Server-side session handling (FR-IAM-001/005/008)
// Session token stored in httpOnly cookie; validated against UserSession table.
// Adversarial hardening: scrypt-salted password hashing (hfx2 format) with
// transparent legacy-hash verification + upgrade-on-login; session timeout clamped.
import { db } from "@/lib/db";
import type { RoleCode } from "@/lib/rbac";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { STAFF_SESSION_CAP, pickSessionEvictions } from "@/lib/session-policy";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "hfx_session";
const DEFAULT_SESSION_MIN = 30; // FR-IAM-008 configurable session expiry

export type SessionUser = {
  sessionId: string;
  userId: string;
  email: string;
  name: string;
  role: RoleCode;
  agentId: string | null;
};

/** v2 format: `hfx2:<salt-hex>:<scrypt-hex>` — salted, 32-byte derived key. */
export function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(pw, salt, 32).toString("hex");
  return `hfx2:${salt}:${hash}`;
}

/**
 * Constant-time verification across hash generations:
 *  - `hfx2:` scrypt (current)
 *  - legacy: bare 64-hex sha256 digest of `hfx-demo:<pw>` (original demo scheme)
 * Callers upgrade on successful login via isLegacyHash().
 */
export function verifyPassword(pw: string, stored: string): boolean {
  try {
    if (stored.startsWith("hfx2:")) {
      const [, salt, hash] = stored.split(":");
      if (!salt || !hash) return false;
      const given = scryptSync(pw, salt, 32);
      const expect = Buffer.from(hash, "hex");
      return given.length === expect.length && timingSafeEqual(given, expect);
    }
    const given = createHash("sha256").update(`hfx-demo:${pw}`).digest("hex");
    const a = Buffer.from(given);
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Legacy = unsalted bare sha256 digest (64 hex chars) from the original scheme. */
export function isLegacyHash(stored: string): boolean {
  return /^[0-9a-f]{64}$/i.test(stored);
}

/** Mint a staff/agent session (BR-045: capped, oldest-wins — the trim runs in
 *  the same tick as the mint so the excess cannot pile up between logins).
 *  `evicted` is surfaced by the login response so the UI can say honestly
 *  which other devices were signed out. */
export async function createSession(userId: string, userAgent?: string): Promise<{ token: string; expiresAt: Date; evicted: number }> {
  let timeoutMin = DEFAULT_SESSION_MIN;
  try {
    const setting = await db.systemSetting.findUnique({ where: { key: "session_timeout_min" } });
    if (setting) timeoutMin = parseInt(setting.value, 10) || DEFAULT_SESSION_MIN;
  } catch { /* fall back to default */ }
  // clamp: a misconfigured/compromised settings write cannot disable expiry
  timeoutMin = Math.min(1440, Math.max(5, timeoutMin));
  const token = randomBytes(32).toString("hex");
  // Sweep round 3: the token is hashed at rest (s1: digest) — a DB dump no
  // longer yields usable staff credentials. The plaintext token lives only in
  // the session cookie.
  const expiresAt = new Date(Date.now() + timeoutMin * 60000);
  const created = await db.userSession.create({
    data: { token: hashSessionToken(token), userId, expiresAt, userAgent: userAgent?.slice(0, 200), ipAddress: "demo" },
  });
  // BR-045: keep only the newest STAFF_SESSION_CAP live sessions for this user.
  const active = await db.userSession.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, createdAt: true, revokedAt: true, expiresAt: true },
    orderBy: { createdAt: "desc" },
    take: 64,
  });
  const plan = pickSessionEvictions(active, STAFF_SESSION_CAP, new Date(), created.id);
  let evicted = 0;
  if (plan.evictedIds.length) {
    const res = await db.userSession.updateMany({ where: { id: { in: plan.evictedIds } }, data: { revokedAt: new Date() } });
    evicted = res.count;
  }
  await db.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
  return { token, expiresAt, evicted };
}

export async function getSessionUser(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  // FR-AGT-003: the agency's status is part of session validity — a suspended
  // or terminated agent's session dies on its very next request instead of
  // trading until the 30-minute expiry. Staff roles have no linked agent and
  // are unaffected.
  const include = { user: { include: { role: true, agent: { select: { status: true } } } } };
  // Digest lookup first (current format); a legacy plaintext row is upgraded
  // on first successful read so old sessions never need a forced logout.
  let session = await db.userSession.findUnique({ where: { token: hashSessionToken(token) }, include });
  if (!session && !isSessionDigest(token)) {
    session = await db.userSession.findUnique({ where: { token }, include });
    if (session && !session.revokedAt && session.expiresAt > new Date() && session.user.status === "ACTIVE") {
      await db.userSession.update({ where: { id: session.id }, data: { token: hashSessionToken(token) } }).catch(() => { });
    }
  }
  if (!session || session.revokedAt || session.expiresAt < new Date()) return null;
  if (session.user.status !== "ACTIVE") return null;
  // FR-AGT-003 deepening: role AGENT is identity-linked to an agency — a live
  // session is only valid while that agency is ACTIVE (see the header note).
  if (session.user.roleCode === "AGENT" && session.user.agent && session.user.agent.status !== "ACTIVE") return null;
  return {
    sessionId: session.id,
    userId: session.user.id,
    email: session.user.email,
    name: session.user.name,
    role: session.user.roleCode as RoleCode,
    agentId: session.user.agentId,
  };
}

export async function revokeSession(token: string): Promise<void> {
  await db.userSession.updateMany({
    where: { token: isSessionDigest(token) ? token : { in: [hashSessionToken(token), token] } },
    data: { revokedAt: new Date() },
  });
}

// FR-IAM-005: record security-sensitive auth events
export async function recordAuthEvent(action: string, email: string, success: boolean, detail?: string): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: "STAFF",
      actorName: email,
      action,
      entityType: "AuthEvent",
      entityId: email,
      afterJson: JSON.stringify({ success, detail }),
      source: "auth",
    },
  });
}
