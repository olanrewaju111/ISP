import { db } from "@/lib/db";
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
    select: { permission: { select: { code: true, action: true } } },
  });
  const effective = roleCode === "AGENT"
    ? grants.filter((grant) => grant.permission.code === "agent.portal")
    : roleCode === "AUDITOR"
      ? grants.filter((grant) => grant.permission.action === "read" && grant.permission.code !== "agent.portal")
      : grants;
  return effective.map((grant) => grant.permission.code).sort();
}

export async function hasRolePermission(roleCode: string, permission: string): Promise<boolean> {
  if (roleCode === "SUPER_ADMIN") return true;
  if (!roleCode || !permission) return false;
  return (await permissionCodesForRole(roleCode)).includes(permission);
}

export async function assertRolePermission(roleCode: string, permission: string): Promise<void> {
  if (!(await hasRolePermission(roleCode, permission))) {
    throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN", status: 403 });
  }
}
