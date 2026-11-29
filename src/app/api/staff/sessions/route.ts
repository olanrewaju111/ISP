// Staff session administration — FR-IAM-008 (SUPER_ADMIN only).
import { NextRequest } from "next/server";
import { requireUser, handle, ok, ApiError } from "@/lib/api";
import { isSuperAdmin } from "@/lib/rbac";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (!isSuperAdmin(user.role)) throw new ApiError("FORBIDDEN", "Staff administration requires SUPER_ADMIN", 403);
    const sessions = await db.userSession.findMany({
      where: { revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      include: { user: { select: { name: true, email: true, roleCode: true } } },
    });
    return ok({
      sessions: sessions.map((s) => ({
        id: s.id, user: s.user.name, email: s.user.email, roleCode: s.user.roleCode,
        createdAt: s.createdAt, expiresAt: s.expiresAt,
      })),
    });
  });
}

/** POST { sessionId } revoke one, or { all: true } revoke every active session (emergency lockout). */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (!isSuperAdmin(user.role)) throw new ApiError("FORBIDDEN", "Staff administration requires SUPER_ADMIN", 403);
    const body = await req.json();
    if (body.all) {
      const res = await db.userSession.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
      await audit({ actor: user, action: "SESSIONS_REVOKE_ALL", entityType: "UserSession", entityId: "all", after: { revoked: res.count } });
      return ok({ revoked: res.count });
    }
    const session = await db.userSession.findUnique({ where: { id: String(body.sessionId ?? "") } });
    if (!session) throw new ApiError("NOT_FOUND", "Session not found", 404);
    await db.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    await audit({ actor: user, action: "SESSION_REVOKE", entityType: "UserSession", entityId: session.id, after: { userId: session.userId } });
    return ok({ revoked: 1 });
  });
}
