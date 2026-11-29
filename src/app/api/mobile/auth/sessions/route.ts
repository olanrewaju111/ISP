// GET/POST /api/mobile/auth/sessions — BR-045 self-service device sessions
// (RUNBOOK §36). Before this route the 14-day customer sessions were
// invisible to their owner: the only revocation rails were "logout this
// device" and "password reset revokes everything" — nothing between "I lost
// my tablet" and "I want to rotate my password". Now the caller sees their
// own live sessions (device label, IP, stamps, which one is THIS device) and
// can revoke one device or sign out everywhere else, keeping the session
// they are holding.
//
// Ownership discipline (FR-CUS-010, mirrors the ticket/payment detail rules):
// every row comes from `portalUserId = caller` — another user's session id is
// an indistinguishable 404, never a 403 (no session-id enumeration). The
// token never appears here (hashed at rest since sweep round 3); device
// label + IP are the owner's own metadata. Mutations are rate-limited per
// portal user (server-resolved id — client headers are attacker-controlled)
// and audited.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { enforceRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";

// Hard cap on the listing — BR-045 caps live rows at 8+1; 64 bounds legacy
// pre-cap floods without being an honest-window problem (eviction trims on
// the next login regardless).
const LIST_TAKE = 64;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    const sessions = await db.customerSession.findMany({
      where: { portalUserId: caller.portalUser.id, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      take: LIST_TAKE,
      select: { id: true, deviceLabel: true, ipAddress: true, createdAt: true, expiresAt: true },
    });
    return ok({
      cap: 8, // BR-045 CUSTOMER_SESSION_CAP — the UI renders the policy, not a magic number
      sessions: sessions.map((s) => ({
        id: s.id,
        deviceLabel: s.deviceLabel,
        ipAddress: s.ipAddress,
        createdAt: s.createdAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        current: s.id === caller.sessionId,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    // Device-revocation volume, not a broadcast channel — mirrors the
    // support-reply limiter (20/10min) at a stricter conversational budget.
    await enforceRateLimit(`portal-sessions:${caller.portalUser.id}`, 10, 10 * 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const action = String(body.action ?? "");

    if (action === "REVOKE_OTHERS") {
      // Keep the caller's session — "sign out everywhere" that locks the
      // phone you are holding would be a self-lockout bug. The password
      // reset remains the true kill-everything rail (§ sweep 3).
      const res = await db.customerSession.updateMany({
        where: { portalUserId: caller.portalUser.id, revokedAt: null, id: { not: caller.sessionId } },
        data: { revokedAt: new Date() },
      });
      // Customer-plane audit: written directly (the shared audit() helper is
      // staff-actor shaped — same convention as PORTAL_PASSWORD_RESET).
      await db.auditLog.create({
        data: {
          actorType: "CUSTOMER", actorId: null, actorName: caller.portalUser.email,
          action: "PORTAL_SESSIONS_REVOKE_OTHERS", entityType: "CustomerSession", entityId: caller.portalUser.id,
          afterJson: JSON.stringify({ revoked: res.count, keptCurrent: true }),
          source: "customer_app",
        },
      });
      return ok({ revoked: res.count });
    }

    if (action === "REVOKE_ONE") {
      const sessionId = String(body.sessionId ?? "").trim();
      if (!sessionId || sessionId.length > 64) throw new ApiError("VALIDATION", "sessionId is required");
      if (sessionId === caller.sessionId) {
        throw new ApiError("VALIDATION", "That is the device you are using — use sign out instead");
      }
      // Owned-by-caller lookup: unknown or foreign ids are the same 404.
      const session = await db.customerSession.findFirst({
        where: { id: sessionId, portalUserId: caller.portalUser.id },
      });
      if (!session) throw new ApiError("NOT_FOUND", "Session not found", 404);
      await db.customerSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      await db.auditLog.create({
        data: {
          actorType: "CUSTOMER", actorId: null, actorName: caller.portalUser.email,
          action: "PORTAL_SESSION_REVOKE", entityType: "CustomerSession", entityId: session.id,
          afterJson: JSON.stringify({ device: session.deviceLabel ?? null }),
          source: "customer_app",
        },
      });
      return ok({ revoked: 1 });
    }

    throw new ApiError("VALIDATION", "action must be REVOKE_ONE or REVOKE_OTHERS");
  });
}
