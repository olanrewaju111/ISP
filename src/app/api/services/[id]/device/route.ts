// POST /api/services/[id]/device — BR-043 support path: reset the PPPoE
// one-device binding. The rule locks PPPoE credentials to the CPE MAC that
// first brought them up (Runbook §26); when a customer legitimately replaces
// their router, support clears the binding here and the next successful
// authorize re-binds to the new CPE. services.write RBAC — never a customer
// action (a stolen credential must not be able to reset its own binding).
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission(req, "services.write");
    const { id } = await ctx.params;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (String(body.action ?? "") !== "RESET_DEVICE_BINDING") {
      throw new ApiError("VALIDATION", "action must be RESET_DEVICE_BINDING");
    }
    const service = await db.service.findUnique({
      where: { id },
      include: { account: { include: { customer: { select: { name: true, code: true } } } } },
    });
    if (!service) throw new ApiError("NOT_FOUND", "Service not found", 404);
    if (service.type !== "PPPOE") throw new ApiError("VALIDATION", "Only PPPoE services carry a device binding (BR-043)");
    if (!service.boundDeviceIdentity) throw new ApiError("VALIDATION", "Service has no bound device to reset");

    await db.service.update({
      where: { id },
      data: { boundDeviceIdentity: null, boundDeviceAt: null },
    });
    await audit({
      actor: user,
      action: "SERVICE_DEVICE_RESET",
      entityType: "Service",
      entityId: service.id,
      before: { boundDevice: service.boundDeviceIdentity },
      after: {
        boundDevice: null,
        serviceCode: service.code,
        identity: service.networkIdentity,
        customer: service.account.customer.code,
        note: "BR-043 device binding cleared — next successful authorize re-binds the new CPE",
      },
    });
    return ok({ service: { id: service.id, code: service.code, type: service.type }, boundDeviceIdentity: null });
  });
}
