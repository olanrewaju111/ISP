// GET /api/auth/me — session context with role modules
import { NextRequest } from "next/server";
import { currentUser, handle, ok } from "@/lib/api";
import { modulesForRole, ROLE_PERMISSION_MAP } from "@/lib/rbac";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await currentUser(req);
    if (!user) return ok({ user: null });
    const agent = user.agentId ? await db.agent.findUnique({ where: { id: user.agentId } }) : null;
    return ok({
      user: {
        id: user.userId, name: user.name, email: user.email, role: user.role, agentId: user.agentId,
        modules: modulesForRole(user.role),
        permissions: ROLE_PERMISSION_MAP[user.role] ?? [],
        agent: agent ? { id: agent.id, code: agent.code, businessName: agent.businessName, status: agent.status } : null,
      },
    });
  });
}
