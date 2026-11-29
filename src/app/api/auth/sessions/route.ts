// GET/POST /api/auth/sessions — BR-045 staff/agent-plane self-service device
// sessions (RUNBOOK §37 — the §36 customer screen folded into the agent
// portal). Before this route the 30-minute staff/agent rows were invisible to
// their owner: the only rails were "logout THIS device" (which kills only the
// presenting token) and the SUPER_ADMIN session administration screen
// (FR-IAM-008, other people's sessions) / password-reset revokes everything.
// Now the caller sees their OWN live sessions (device label, IP, stamps, which
// row is THIS sign-in) and can revoke one device or sign out everywhere else,
// keeping the session they are holding. The same route serves console staff —
// the agent portal and the console render the identical AgentPortalView.
//
// Ownership discipline (mirrors the §36 customer route and the ticket/payment
// detail rules): every row comes from `userId = caller` — another user's
// session id is an indistinguishable 404, never a 403 (no session-id
// enumeration). The token never appears here (hashed at rest since sweep
// round 3); userAgent + IP are the owner's own metadata. Mutations are
// rate-limited per user (server-resolved id — client headers are
// attacker-controlled) and audited with the staff-plane audit() helper
// (actorType AGENT/STAFF resolved from the role).
import { NextRequest } from "next/server";
import { handle, ok, ApiError, requireUser } from "@/lib/api";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { db } from "@/lib/db";
import { STAFF_SESSION_CAP } from "@/lib/session-policy";

// Hard cap on the listing — BR-045 caps live staff/agent rows at 5+1; 64
// bounds legacy pre-cap floods without being an honest-window problem
// (eviction trims on the next login regardless).
const LIST_TAKE = 64;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const sessions = await db.userSession.findMany({
      where: { userId: user.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      take: LIST_TAKE,
      select: { id: true, userAgent: true, ipAddress: true, createdAt: true, expiresAt: true },
    });
    return ok({
      cap: STAFF_SESSION_CAP, // BR-045 — the UI renders the policy, not a magic number
      sessions: sessions.map((s) => ({
        id: s.id,
        // The stored userAgent string IS this plane's device description
        // (customers get a deviceLabel from the app; staff logins record the
        // browser UA). The client renders a shortened, honest label.
        deviceLabel: s.userAgent,
        ipAddress: s.ipAddress,
        createdAt: s.createdAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        current: s.id === user.sessionId,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    // Device-revocation volume, not a broadcast channel — same budget as the
    // customer plane (§36: 10/10min per user, server-resolved id).
    await enforceRateLimit(`staff-sessions:${user.userId}`, 10, 10 * 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const action = String(body.action ?? "");

    if (action === "REVOKE_OTHERS") {
      // Keep the caller's session — "sign out everywhere" that locks the
      // device you are using would be a self-lockout bug (§36). The
      // password reset remains the true kill-everything rail (AX-40).
      const res = await db.userSession.updateMany({
        where: { userId: user.userId, revokedAt: null, id: { not: user.sessionId } },
        data: { revokedAt: new Date() },
      });
      await audit({
        actor: user,
        action: "SESSIONS_REVOKE_OTHERS_SELF",
        entityType: "UserSession",
        entityId: user.userId,
        after: { revoked: res.count, keptCurrent: true },
      });
      return ok({ revoked: res.count });
    }

    if (action === "REVOKE_ONE") {
      const sessionId = String(body.sessionId ?? "").trim();
      if (!sessionId || sessionId.length > 64) throw new ApiError("VALIDATION", "sessionId is required");
      if (sessionId === user.sessionId) {
        throw new ApiError("VALIDATION", "That is the device you are using — use sign out instead");
      }
      // Owned-by-caller lookup: unknown or foreign ids are the same 404.
      const session = await db.userSession.findFirst({
        where: { id: sessionId, userId: user.userId },
      });
      if (!session) throw new ApiError("NOT_FOUND", "Session not found", 404);
      await db.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      await audit({
        actor: user,
        action: "SESSION_REVOKE_SELF",
        entityType: "UserSession",
        entityId: session.id,
        after: { ip: session.ipAddress ?? null, device: session.userAgent ?? null },
      });
      return ok({ revoked: 1 });
    }

    throw new ApiError("VALIDATION", "action must be REVOKE_ONE or REVOKE_OTHERS");
  });
}
