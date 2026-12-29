import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";

/**
 * Runtime authorization source for staff roles. SUPER_ADMIN is an immutable
 * platform break-glass role; all other roles are resolved from RolePermission
 * on every request so grants/revocations take effect immediately.
 */
export async function permissionCodesForRole(roleCode: string): Promise<string[]> {
  if (roleCode === "SUPER_ADMIN") {
    return (await db.permission.findMany({ select: { code: true }, orderBy: { code: "asc" } })).map((p) => p.code);
  }
  const grants = await db.rolePermission.findMany({
    where: { roleCode },
    select: { permission: { select: { code: true } } },
    orderBy: { permission: { code: "asc" } },
  });
  return grants.map((grant) => grant.permission.code);
}

export async function hasRolePermission(roleCode: string, permission: string): Promise<boolean> {
  if (roleCode === "SUPER_ADMIN") return true;
  if (!roleCode || !permission) return false;
  const grant = await db.rolePermission.findFirst({
    where: { roleCode, permission: { code: permission } },
    select: { roleCode: true },
  });
  return grant !== null;
}

export async function assertRolePermission(roleCode: string, permission: string): Promise<void> {
  if (!(await hasRolePermission(roleCode, permission))) {
    throw new ApiError("FORBIDDEN", "You do not have permission to complete this action.", 403);
  }
}
