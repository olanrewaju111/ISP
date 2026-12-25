// POST /api/mobile/services/[id]/credentials — BR-043 customer plane (§27):
// the owner of a PPPoE line can reveal or rotate its dial-in secret from the
// portal. Mirrors the staff-side /api/services/[id]/device split of duties:
// the customer may handle the SECRET but never the BINDING — a stolen
// credential must not be able to unbind itself, so RESET_DEVICE_BINDING stays
// staff-only (Runbook §26). Every call is audited and rate-limited; the secret
// itself never appears in any audit payload.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { generatePppoeSecret } from "@/lib/pppoe-secret";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = await requireCustomer(req);
    const { id } = await ctx.params;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = String(body.action ?? "");
    if (action !== "REVEAL_PASSWORD" && action !== "ROTATE_PASSWORD") {
      throw new ApiError("VALIDATION", "action must be REVEAL_PASSWORD or ROTATE_PASSWORD");
    }

    // Ownership BEFORE anything action-specific: a foreign or nonexistent id is
    // the same 404 — no cross-account existence oracle on the credentials path.
    const service = await db.service.findFirst({
      where: { id, customerAccountId: auth.account.id },
      include: { account: { include: { customer: { select: { code: true } } } } },
    });
    if (!service) throw new ApiError("NOT_FOUND", "Service not found", 404);
    if (service.type !== "PPPOE") {
      throw new ApiError("VALIDATION", "Only PPPoE services carry dial-in credentials (BR-043)");
    }

    const ip = clientIp(req);
    if (action === "REVEAL_PASSWORD") {
      // Reveal is an unauthenticated-equivalent oracle if abused: one call per
      // line per hour, per account and per IP caps on top — a harvested
      // customer session cannot mine the whole estate's secrets quickly.
      await enforceRateLimitStrict(`pppoe-reveal:ip:${ip}`, 20, 3_600_000);
      await enforceRateLimitStrict(`pppoe-reveal:acct:${auth.account.id}`, 10, 3_600_000);
      await enforceRateLimitStrict(`pppoe-reveal:svc:${service.id}`, 5, 3_600_000);
      await db.auditLog.create({
        data: {
          actorType: "CUSTOMER", actorId: null, actorName: auth.portalUser.email,
          action: "PPPOE_CREDENTIALS_VIEWED", entityType: "Service", entityId: service.id,
          afterJson: JSON.stringify({
            serviceCode: service.code,
            identity: service.networkIdentity,
            provisioned: Boolean(service.radiusSecret),
          }),
          source: "customer_app",
        },
      });
      // The dial-in secret is stored for Cleartext-Password RADIUS (TAD §10.2),
      // so the owner gets exactly what the wire verifies against — their own
      // line's secret, once, through an audited channel.
      return ok({ password: service.radiusSecret ?? null });
    }

    // ROTATE_PASSWORD — generate, never accept input: a generated secret cannot
    // be weak, reused or a previously leaked one. The BR-043 device binding is
    // deliberately untouched (the same CPE stays bound; only the password the
    // CPE presents changes) and live RADIUS sessions are not killed — PPPoE
    // sessions persist until the NAS drops them; the next re-auth uses the new
    // secret. The new secret is returned exactly once and never logged.
    await enforceRateLimitStrict(`pppoe-rotate:ip:${ip}`, 12, 86_400_000);
    await enforceRateLimitStrict(`pppoe-rotate:acct:${auth.account.id}`, 6, 86_400_000);
    await enforceRateLimitStrict(`pppoe-rotate:svc:${service.id}`, 4, 86_400_000);
    // A short post-commit cooldown makes rapid duplicate submissions deterministic:
    // if the first request has committed before the second reaches this point,
    // the audit row still prevents a second secret from immediately replacing it.
    // True overlapping requests remain protected by the compare-and-swap below.
    const recentRotation = await db.auditLog.findFirst({
      where: {
        action: "PPPOE_CREDENTIALS_ROTATED",
        entityType: "Service",
        entityId: service.id,
        createdAt: { gte: new Date(Date.now() - 2_000) },
      },
      select: { id: true },
    });
    if (recentRotation) {
      throw new ApiError("CONFLICT", "A credential rotation was just completed. Wait briefly before trying again.", 409);
    }
    const secret = generatePppoeSecret();
    // Compare-and-swap prevents two concurrent rotations from returning two
    // different credentials while only the last one remains valid. The audit
    // event commits atomically with the credential change so an audit outage
    // cannot turn a successful rotation into an ambiguous HTTP 500.
    try {
      await db.$transaction(async (tx) => {
        const changed = await tx.service.updateMany({
          where: { id: service.id, customerAccountId: auth.account.id, radiusSecret: service.radiusSecret },
          data: { radiusSecret: secret },
        });
        if (changed.count !== 1) {
          throw new ApiError("CONFLICT", "Credentials changed during this request. Reload the service and try again.", 409);
        }
        await tx.auditLog.create({
          data: {
            actorType: "CUSTOMER", actorId: null, actorName: auth.portalUser.email,
            action: "PPPOE_CREDENTIALS_ROTATED", entityType: "Service", entityId: service.id,
            afterJson: JSON.stringify({
              serviceCode: service.code,
              identity: service.networkIdentity,
              hadPreviousSecret: Boolean(service.radiusSecret),
              bindingUntouched: Boolean(service.boundDeviceIdentity) || undefined,
              note: "dial-in secret replaced from the customer portal; BR-043 device binding untouched",
            }),
            source: "customer_app",
          },
        });
      }, process.env.DATABASE_URL?.startsWith("file:") ? undefined : { isolationLevel: "Serializable" });
    } catch (error) {
      if ((error as { code?: string }).code === "P2034") {
        throw new ApiError("CONFLICT", "Credentials changed during this request. Reload the service and try again.", 409);
      }
      throw error;
    }
    return ok({ password: secret });
  });
}
