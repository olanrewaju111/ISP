// POST /api/mobile/subscriptions/[id]/auto-renew — FR-REN-002: customers manage
// auto-renewal per eligible subscription, server-validated with a confirmation echo
// explaining amount, renewal date, funding source and the insufficient-funds path
// (UI-UX §6.9).
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    const { id } = await ctx.params;
    const body = await req.json();
    if (typeof body.enabled !== "boolean") throw new ApiError("VALIDATION", "enabled (boolean) is required");

    const sub = await db.subscription.findFirst({
      where: { id, customerAccountId: caller.account.id },
      include: { product: true },
    });
    if (!sub) throw new ApiError("NOT_FOUND", "Subscription not found", 404);
    if (!["ACTIVE", "SCHEDULED"].includes(sub.status)) {
      throw new ApiError("VALIDATION", "Auto-renewal can only be changed for active or scheduled subscriptions", 400);
    }

    // Guarded claim (sweep round 3): the plain update let two concurrent toggles
    // last-write-win; the row must still carry the observed autoRenew value.
    const flipped = await db.subscription.updateMany({
      where: { id: sub.id, autoRenew: sub.autoRenew, status: sub.status },
      data: { autoRenew: body.enabled },
    });
    if (flipped.count === 0) throw new ApiError("CONCURRENT_MODIFICATION", "Auto-renew was just changed elsewhere — reload and retry", 409);
    const updated = await db.subscription.findUnique({ where: { id: sub.id }, select: { id: true, reference: true, autoRenew: true } });
    if (!updated) throw new ApiError("NOT_FOUND", "Subscription not found", 404);
    await db.subscriptionEvent.create({
      data: { subscriptionId: sub.id, event: "AUTO_RENEW_CHANGE", fromStatus: sub.status, toStatus: sub.status, actor: caller.portalUser.email, note: body.enabled ? "Auto-renewal enabled via customer app" : "Auto-renewal disabled via customer app", correlationId: null },
    });
    await audit({
      actor: null,
      action: "AUTO_RENEW_CHANGE",
      entityType: "Subscription",
      entityId: sub.id,
      before: { autoRenew: sub.autoRenew },
      after: { autoRenew: body.enabled, by: caller.portalUser.email },
      source: "customer_app",
    });

    // UI-UX 6.9 explanation contract
    return ok({
      subscription: { id: updated.id, reference: updated.reference, autoRenew: updated.autoRenew },
      explanation: {
        renewalAmountNaira: sub.priceAtPurchase / 100,
        renewalDate: sub.expiryTime?.toISOString() ?? null,
        fundingSource: "Wallet balance",
        onInsufficientFunds: "The renewal is retried; if the wallet lacks the full amount nothing is debited (FR-REN-006) and you are notified (FR-REN-009).",
        note: sub.product.validityDays ? `Renewal extends validity by ${sub.product.validityDays} days.` : sub.product.validityHours ? `Renewal extends validity by ${sub.product.validityHours} hours.` : null,
      },
    });
  });
}
