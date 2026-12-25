// GET/PATCH /api/subscriptions/[id] — detail + lifecycle actions
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { maskVoucherCode } from "@/lib/format";
import { audit } from "@/lib/audit";
import { activateNow, suspendSubscription, reactivateSubscription, cancelSubscription, renewSubscription } from "@/lib/subscription";
import { evaluateFup } from "@/lib/fup";
import { stripSecretsDeep } from "@/lib/redact";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requirePermission(req, "subscriptions.read");
    const { id } = await ctx.params;
    const sub = await db.subscription.findUnique({
      where: { id },
      include: {
        product: true, service: { include: { nasDevice: true } },
        account: { include: { customer: true, wallet: { select: { balance: true } } } },
        events: { orderBy: { createdAt: "desc" } },
        voucher: true, promotion: true,
        fupCounters: {
          orderBy: { periodKey: "desc" }, take: 3,
          include: { policy: { select: { code: true, name: true, thresholdMb: true, postAction: true, postSpeedKbps: true } } },
        },
        radiusSessions: { where: { status: "ACTIVE" } },
        entitlements: true,
      },
    });
    if (!sub) throw new ApiError("NOT_FOUND", "Subscription not found", 404);
    const sessions = await db.radiusSession.findMany({ where: { subscriptionId: id } });
    // Security: mask the redeemed voucher's code (last 6 digits hidden) — codes
    // are only revealed in full on the post-sale receipt (FR-VCH-009).
    const subscription = {
      ...sub,
      voucher: sub.voucher ? { ...sub.voucher, code: maskVoucherCode(sub.voucher.code) } : null,
    };
    // Security (sweep round 3): the include used to return the RAW nasDevice row
    // (apiSecret/coaSecret/apiUsername — BR-025 write-only credentials) and the
    // raw service row (radiusSecret — the subscriber's PPPoE password) to every
    // subscriptions.read holder incl. SUPPORT_AGENT. stripSecretsDeep nulls the
    // credential fields wherever they appear in the embedded relations.
    return ok({ subscription: stripSecretsDeep(subscription), radiusSessions: sessions });
  });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission(req, "subscriptions.write");
    const { id } = await ctx.params;
    const body = await req.json();
    const action = String(body.action ?? "");

    switch (action) {
      case "ACTIVATE_NOW":
        await activateNow(id, user);
        break;
      case "RENEW": {
        const idempotencyKey = String(body.idempotencyKey ?? "").trim();
        if (idempotencyKey.length < 16 || idempotencyKey.length > 128) {
          throw new ApiError("VALIDATION", "A stable 16-128 character idempotency key is required for renewal", 400);
        }
        if (!Object.prototype.hasOwnProperty.call(body, "expectedExpiryTime")) {
          throw new ApiError("VALIDATION", "The subscription expiry observed by the client is required for renewal", 400);
        }
        if (body.expectedExpiryTime !== null && typeof body.expectedExpiryTime !== "string") {
          throw new ApiError("VALIDATION", "expectedExpiryTime must be an ISO date string or null", 400);
        }
        const expectedExpiryTime = body.expectedExpiryTime === null ? null : new Date(body.expectedExpiryTime);
        if (expectedExpiryTime && Number.isNaN(expectedExpiryTime.getTime())) {
          throw new ApiError("VALIDATION", "expectedExpiryTime must be a valid ISO date or null", 400);
        }
        await renewSubscription(id, user, { idempotencyKey, expectedExpiryTime });
        break;
      }
      case "SUSPEND":
        await suspendSubscription(id, user, String(body.reason ?? "Administrative suspension"));
        break;
      case "REACTIVATE":
        await reactivateSubscription(id, user);
        break;
      case "CANCEL":
        await cancelSubscription(id, user, String(body.reason ?? "Customer request"));
        break;
      case "TOGGLE_AUTO_RENEW": {
        const sub = await db.subscription.findUnique({ where: { id } });
        if (!sub) throw new ApiError("NOT_FOUND", "Subscription not found", 404);
        // Guarded claim (sweep round 3): two concurrent toggles collapsed to one
        // effective toggle under last-write-wins. The update only lands when the
        // row still carries the observed value.
        const flipped = await db.subscription.updateMany({
          where: { id, autoRenew: sub.autoRenew },
          data: { autoRenew: !sub.autoRenew },
        });
        if (flipped.count === 0) throw new ApiError("CONCURRENT_MODIFICATION", "Auto-renew was toggled concurrently — reload and retry", 409);
        await db.subscriptionEvent.create({
          data: { subscriptionId: id, event: "AUTO_RENEW_TOGGLED", toStatus: sub.status, actor: user.name, note: `Auto-renewal ${!sub.autoRenew ? "enabled" : "disabled"} (BR-009)` },
        });
        await audit({ actor: user, action: "SUBSCRIPTION_AUTO_RENEW_TOGGLE", entityType: "Subscription", entityId: id, before: { autoRenew: sub.autoRenew }, after: { autoRenew: !sub.autoRenew } });
        break;
      }
      case "EVALUATE_FUP":
        await evaluateFup(id);
        break;
      default:
        throw new ApiError("VALIDATION", `Unknown action '${action}'`);
    }
    const sub = await db.subscription.findUnique({ where: { id }, include: { events: { orderBy: { createdAt: "desc" }, take: 5 } } });
    return ok({ subscription: sub });
  });
}
