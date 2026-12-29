// Super Admin role-permission moderation. The catalog is intentionally
// read-only: a grant is meaningful only when application code enforces it.
import { NextRequest } from "next/server";
import { requireUser, handle, ok, ApiError } from "@/lib/api";
import { isSuperAdmin } from "@/lib/rbac";
import { db } from "@/lib/db";
import { auditInTx } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const actor = await requireUser(req);
    if (!isSuperAdmin(actor.role)) throw new ApiError("FORBIDDEN", "Role administration requires SUPER_ADMIN", 403);

    const [roles, permissions, grants] = await Promise.all([
      db.role.findMany({ orderBy: { code: "asc" } }),
      db.permission.findMany({ orderBy: [{ module: "asc" }, { code: "asc" }] }),
      db.rolePermission.findMany({ select: { roleCode: true, permission: { select: { code: true } } } }),
    ]);
    const byRole: Record<string, string[]> = {};
    for (const grant of grants) (byRole[grant.roleCode] ??= []).push(grant.permission.code);
    return ok({
      roles: roles.map((role) => ({
        code: role.code, name: role.name, description: role.description,
        isSystem: role.isSystem,
        permissionCodes: role.code === "SUPER_ADMIN"
          ? permissions.map((p) => p.code)
          : role.code === "AGENT"
            ? (byRole[role.code] ?? []).filter((code) => code === "agent.portal")
            : role.code === "AUDITOR"
              ? (byRole[role.code] ?? []).filter((code) => code !== "agent.portal" && permissions.some((permission) => permission.code === code && permission.action === "read"))
              : (byRole[role.code] ?? []),
        locked: role.code === "SUPER_ADMIN",
      })),
      permissions: permissions.map((permission) => ({
        code: permission.code, module: permission.module, action: permission.action,
        description: permission.description,
      })),
    });
  });
}

/** Replace a role's complete grant set atomically; omitted grants are revoked. */
export async function PUT(req: NextRequest) {
  return handle(async () => {
    const actor = await requireUser(req);
    if (!isSuperAdmin(actor.role)) throw new ApiError("FORBIDDEN", "Role administration requires SUPER_ADMIN", 403);
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError("VALIDATION", "A JSON object is required");
    }
    const roleCode = typeof body.roleCode === "string" ? body.roleCode.trim() : "";
    const permissionCodes = body.permissionCodes;
    if (!roleCode || !Array.isArray(permissionCodes) || permissionCodes.length > 200 ||
        permissionCodes.some((code: unknown) => typeof code !== "string" || code.length > 128)) {
      throw new ApiError("VALIDATION", "roleCode and a valid permissionCodes array are required");
    }
    if (roleCode === "SUPER_ADMIN") {
      throw new ApiError("FORBIDDEN", "SUPER_ADMIN permissions are immutable and cannot be reduced", 403);
    }
    const uniqueCodes = [...new Set(permissionCodes as string[])];
    const result = await db.$transaction(async (tx) => {
      const role = await tx.role.findUnique({ where: { code: roleCode } });
      if (!role) throw new ApiError("NOT_FOUND", "Role not found", 404);
      const catalog = await tx.permission.findMany({
        where: { code: { in: uniqueCodes } },
        select: { id: true, code: true, action: true },
      });
      if (catalog.length !== uniqueCodes.length) {
        throw new ApiError("VALIDATION", "One or more permission codes are not in the permission catalog");
      }
      // These two roles carry hard security semantics beyond ordinary RBAC:
      // AGENT is an external, agency-scoped identity; AUDITOR is read-only.
      // Do not let a configurable grant bypass those non-negotiable boundaries.
      if (roleCode === "AGENT" && (uniqueCodes.length !== 1 || uniqueCodes[0] !== "agent.portal")) {
        throw new ApiError("VALIDATION", "AGENT is an agency-scoped role and must retain its required agent.portal permission");
      }
      if (roleCode === "AUDITOR" && catalog.some((permission) => permission.action !== "read" || permission.code === "agent.portal")) {
        throw new ApiError("VALIDATION", "AUDITOR is read-only and cannot receive write, approve, admin or agency-portal permissions");
      }
      const before = await tx.rolePermission.findMany({
        where: { roleCode },
        select: { permission: { select: { code: true } } },
      });
      const beforeCodes = before.map((grant) => grant.permission.code).sort();
      const afterCodes = [...uniqueCodes].sort();
      if (JSON.stringify(beforeCodes) === JSON.stringify(afterCodes)) {
        return { roleCode, permissionCodes: afterCodes, sessionsRevokedForUsers: 0, unchanged: true };
      }
      await tx.rolePermission.deleteMany({ where: { roleCode } });
      for (const permission of catalog) {
        await tx.rolePermission.create({ data: { roleCode, permissionId: permission.id } });
      }
      const affected = await tx.user.findMany({ where: { roleCode }, select: { id: true } });
      if (affected.length) {
        await tx.userSession.updateMany({
          where: { userId: { in: affected.map((user) => user.id) }, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      await auditInTx(tx, {
        actor,
        action: "ROLE_PERMISSIONS_REPLACE",
        entityType: "Role",
        entityId: roleCode,
        before: { permissionCodes: beforeCodes },
        after: { permissionCodes: afterCodes, sessionsRevokedForUsers: affected.length },
      });
      return { roleCode, permissionCodes: afterCodes, sessionsRevokedForUsers: affected.length };
    }, { isolationLevel: "Serializable" }).catch((error) => {
      if ((error as { code?: string })?.code === "P2034") {
        throw new ApiError("CONFLICT", "Role permissions changed concurrently. Reload and retry.", 409);
      }
      throw error;
    });
    return ok(result);
  });
}
