// Server-side session handling (FR-IAM-001/005/008)
// Session token stored in httpOnly cookie; validated against UserSession table.
// Adversarial hardening: scrypt-salted password hashing (hfx2 format) with
// transparent legacy-hash verification + upgrade-on-login; session timeout clamped.
import { db } from "@/lib/db";
import type { RoleCode } from "@/lib/rbac";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { STAFF_SESSION_CAP, isSessionExpired, pickSessionEvictions } from "@/lib/session-policy";
import { randomBytes } from "node:crypto";
import { hashPassword, isLegacyHash, verifyPassword } from "@/lib/password-hash.mjs";

export { hashPassword, isLegacyHash, verifyPassword } from "@/lib/password-hash.mjs";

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

/** Mint a staff/agent session (BR-045: capped, oldest-wins — the trim runs in
 *  the same tick as the mint so the excess cannot pile up between logins).
 *  `evicted` is surfaced by the login response so the UI can say honestly
 *  which other devices were signed out. */
export async function createSession(userId: string, userAgent: string | undefined, expectedPasswordHash: string, expectedRoleCode: string, expectedAgentId: string | null, ipAddress?: string): Promise<{ token: string; expiresAt: Date; evicted: number }> {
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
  const now = new Date();
  // Lock the parent user row before reading the session set. Concurrent logins
  // for this identity serialize on this write, so each transaction sees the
  // previous login's committed session and cannot overrun STAFF_SESSION_CAP.
  const result = await db.$transaction(async (tx) => {
    // Compare-and-swap the exact password hash verified by the login route.
    // A concurrent password reset either commits first (this login fails) or
    // waits for this transaction and then revokes the newly-created session.
    const passwordGuard = await tx.user.updateMany({
      where: { id: userId, passwordHash: expectedPasswordHash, status: "ACTIVE", roleCode: expectedRoleCode, agentId: expectedAgentId },
      data: { lastLoginAt: now },
    });
    if (passwordGuard.count !== 1) {
      throw Object.assign(new Error("Credentials changed; please sign in again"), {
        code: "UNAUTHENTICATED",
        status: 401,
      });
    }
    if (expectedRoleCode === "AGENT") {
      // Hold a shared row lock until this session transaction commits. An
      // agency status update takes an exclusive row lock and then revokes all
      // linked sessions; it therefore cannot miss a session being minted now.
      let activeAgency = false;
      if (expectedAgentId && process.env.DATABASE_URL?.startsWith("postgres")) {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Agent" WHERE "id" = ${expectedAgentId} AND "status" = 'ACTIVE' FOR SHARE`;
        activeAgency = rows.length === 1;
      } else if (expectedAgentId) {
        const agent = await tx.agent.findUnique({ where: { id: expectedAgentId }, select: { status: true } });
        activeAgency = agent?.status === "ACTIVE";
      }
      if (!activeAgency) {
        throw Object.assign(new Error("Agency is not active; please contact support"), {
          code: "AGENT_INACTIVE",
          status: 403,
        });
      }
    }
    const created = await tx.userSession.create({
      data: { token: hashSessionToken(token), userId, expiresAt, userAgent: userAgent?.slice(0, 200), ipAddress: ipAddress?.slice(0, 60) ?? null },
    });
    const active = await tx.userSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true, createdAt: true, revokedAt: true, expiresAt: true },
      orderBy: { createdAt: "desc" },
    });
    const plan = pickSessionEvictions(active, STAFF_SESSION_CAP, now, created.id);
    let evicted = 0;
    if (plan.evictedIds.length) {
      const res = await tx.userSession.updateMany({ where: { id: { in: plan.evictedIds } }, data: { revokedAt: now } });
      evicted = res.count;
    }
    return { evicted };
  });
  return { token, expiresAt, evicted: result.evicted };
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
  if (!session || session.revokedAt || isSessionExpired(session.expiresAt)) return null;
  if (session.user.status !== "ACTIVE") return null;
  // FR-AGT-003 deepening: role AGENT is identity-linked to an agency — a live
  // session is only valid while that agency is ACTIVE (see the header note).
  if (session.user.roleCode === "AGENT" && (!session.user.agent || session.user.agent.status !== "ACTIVE")) return null;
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
