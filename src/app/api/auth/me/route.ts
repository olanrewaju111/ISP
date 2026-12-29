// GET /api/auth/me — session context with role modules
import { NextRequest } from "next/server";
import { currentUser, handle, ok } from "@/lib/api";
import { modulesForPermissions } from "@/lib/rbac";
import { permissionCodesForRole } from "@/lib/role-authorization";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await currentUser(req);
    if (!user) return ok({ user: null });
    const [agent, permissions] = await Promise.all([
      user.agentId ? db.agent.findUnique({ where: { id: user.agentId } }) : Promise.resolve(null),
      permissionCodesForRole(user.role),
    ]);
    return ok({
      user: {
        id: user.userId, name: user.name, email: user.email, role: user.role, agentId: user.agentId,
        modules: modulesForPermissions(user.role === "SUPER_ADMIN" ? ["*", ...permissions] : permissions),
        permissions: user.role === "SUPER_ADMIN" ? ["*", ...permissions] : permissions,
        agent: agent ? { id: agent.id, code: agent.code, businessName: agent.businessName, status: agent.status } : null,
      },
    });
  });
}
