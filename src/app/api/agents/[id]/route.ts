// PATCH /api/agents/[id] — approve/suspend agent, adjust limits (FR-AGT-003/007)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission(req, "agents.write");
    const { id } = await ctx.params;
    const body = await req.json();
    const before = await db.agent.findUnique({ where: { id } });
    if (!before) throw new ApiError("NOT_FOUND", "Agent not found", 404);
    const data: Record<string, unknown> = {};
    if (body.status) {
      if (!["PENDING", "ACTIVE", "SUSPENDED", "TERMINATED"].includes(body.status)) {
        throw new ApiError("VALIDATION", "Invalid agent status (FR-AGT-003)");
      }
      data.status = body.status;
    }
    // Numeric clamps (adversarial sweep): absurd commission rates corrupt payout
    // records; non-finite limits 500'd or wrote garbage.
    if (body.purchaseLimitNaira !== undefined) {
      const limit = Number(body.purchaseLimitNaira);
      if (!Number.isFinite(limit) || limit <= 0 || limit > 50_000_000) {
        throw new ApiError("VALIDATION", "purchaseLimitNaira must be between ₦1 and ₦50,000,000");
      }
      data.purchaseLimitKobo = Math.round(limit * 100);
    }
    if (body.commissionRate !== undefined) {
      const rate = Number(body.commissionRate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
        throw new ApiError("VALIDATION", "commissionRate must be between 0 and 1 (e.g. 0.1 = 10%)");
      }
      data.commissionRate = rate;
    }
    const agent = await db.agent.update({ where: { id }, data });
    // FR-AGT-003 deepening: a status change takes effect IMMEDIATELY — every
    // live session of the agency's portal users is revoked (suspension is
    // "sign out everywhere" for the agency). getSessionUser also re-checks
    // the agency status per request, so a session minted in the microseconds
    // between revoke and commit still dies on its next call.
    let revokedSessions = 0;
    if (body.status && data.status !== before.status) {
      const res = await db.userSession.updateMany({
        where: { revokedAt: null, user: { agentId: id } },
        data: { revokedAt: new Date() },
      });
      revokedSessions = res.count;
    }
    await audit({ actor: user, action: "AGENT_UPDATE", entityType: "Agent", entityId: id, before, after: { ...data, revokedSessions } });
    return ok({ agent: { id: agent.id, code: agent.code, status: agent.status } });
  });
}
