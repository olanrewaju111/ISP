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
    // Agency status and all linked staff-session revocations commit
    // together. createSession holds a shared lock on the agency row while
    // minting an AGENT session, so this update waits for in-flight logins and
    // the revocation sweep cannot miss a session created during suspension.
    const { agent, revokedSessions } = await db.$transaction(async (tx) => {
      const current = await tx.agent.findUnique({ where: { id }, select: { status: true } });
      if (!current) throw new ApiError("NOT_FOUND", "Agent not found", 404);
      const updated = await tx.agent.update({ where: { id }, data });
      let revoked = 0;
      if (body.status && data.status !== current.status) {
        const result = await tx.userSession.updateMany({
          where: { revokedAt: null, user: { agentId: id } },
          data: { revokedAt: new Date() },
        });
        revoked = result.count;
      }
      return { agent: updated, revokedSessions: revoked };
    });
    await audit({ actor: user, action: "AGENT_UPDATE", entityType: "Agent", entityId: id, before, after: { ...data, revokedSessions } });
    return ok({ agent: { id: agent.id, code: agent.code, status: agent.status } });
  });
}
