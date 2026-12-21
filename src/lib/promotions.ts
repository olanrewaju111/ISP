// Promotion allocation helper — FR-PRO-006/007/008
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import { notifyAccount } from "@/lib/wallet";

const GB = 1024;

export async function grantEntitlement(opts: {
  promotionId: string;
  accountId: string;
  actor: SessionUser | null;
  autoEligibilityCheck?: boolean;
}): Promise<{ entitlementId: string; grantedGb: number; requiresApproval: boolean }> {
  const promo = await db.promotion.findUnique({ where: { id: opts.promotionId } });
  if (!promo) throw Object.assign(new Error("Promotion not found"), { code: "NOT_FOUND", status: 404 });
  if (promo.status !== "ACTIVE") throw Object.assign(new Error(`Promotion is ${promo.status}`), { code: "PROMO_INACTIVE", status: 422 });
  const now = new Date();
  if (promo.startsAt > now || promo.endsAt < now) {
    throw Object.assign(new Error("Promotion outside its validity window (FR-PRO-005)"), { code: "PROMO_WINDOW", status: 422 });
  }
  if (promo.maxRedemptions && promo.allocatedCount >= promo.maxRedemptions) {
    throw Object.assign(new Error("Redemption limit exhausted (FR-PRO-006)"), { code: "LIMIT_REACHED", status: 422 });
  }
  const acct = await db.customerAccount.findUnique({ where: { id: opts.accountId }, include: { customer: true } });
  if (!acct) throw Object.assign(new Error("Customer account not found"), { code: "NOT_FOUND", status: 404 });

  // FR-PRO-002 eligibility criteria
  if (opts.autoEligibilityCheck !== false) {
    const elig = JSON.parse(promo.eligibilityJson || "{}");
    if (elig.customerTypes?.length && !elig.customerTypes.includes(acct.customer.type)) {
      throw Object.assign(new Error(`Customer type ${acct.customer.type} not eligible`), { code: "NOT_ELIGIBLE", status: 422 });
    }
    if (elig.areas?.length && acct.customer.area && !elig.areas.includes(acct.customer.area)) {
      throw Object.assign(new Error(`Area ${acct.customer.area} not eligible`), { code: "NOT_ELIGIBLE", status: 422 });
    }
  }

  const ent = JSON.parse(promo.entitlementJson || "{}");
  const dup = await db.promotionalEntitlement.findFirst({
    where: { promotionId: promo.id, customerAccountId: opts.accountId, status: { in: ["ALLOCATED", "ACTIVE"] } },
  });
  if (dup) throw Object.assign(new Error("Customer already holds this promotion (FR-NTF-006 duplicate control)"), { code: "ALREADY_ALLOCATED", status: 422 });

  const activeSub = await db.subscription.findFirst({
    where: { customerAccountId: opts.accountId, status: "ACTIVE" },
    orderBy: { activationTime: "desc" },
    select: { id: true, status: true },
  });
  const entitlement = await db.$transaction(async (tx) => {
    const created = await tx.promotionalEntitlement.create({
      data: {
        promotionId: promo.id,
        customerAccountId: opts.accountId,
        subscriptionId: activeSub?.id ?? null,
        entitlementType: promo.entitlementType === "COMBINED" ? "DATA" : promo.entitlementType,
        dataMbGranted: (ent.dataMb ?? 0),
        status: "ACTIVE",
        grantedBy: opts.actor?.name ?? "AUTO",
        expiresAt: new Date(Date.now() + (ent.validityDays ?? 14) * 864e5),
      },
    });
    await tx.promotion.update({ where: { id: promo.id }, data: { allocatedCount: { increment: 1 } } });
    // Keep the subscription aggregate and the entitlement ledger in the same
    // commit. The RADIUS accounting path consumes both records together.
    if (activeSub && ent.dataMb) {
      await tx.subscription.update({
        where: { id: activeSub.id }, data: { promoDataMb: { increment: ent.dataMb } },
      });
      await tx.subscriptionEvent.create({
        data: {
          subscriptionId: activeSub.id, event: "PROMO_GRANTED", toStatus: activeSub.status,
          actor: opts.actor?.name ?? "AUTO",
          note: `${promo.code}: +${(ent.dataMb / GB).toFixed(1)}GB promotional data`,
        },
      });
    }
    return created;
  });
  await notifyAccount({
    customerAccountId: opts.accountId,
    title: "Promotional data granted",
    body: `You received ${(ent.dataMb ? ent.dataMb / GB : 0).toFixed(1)}GB complimentary data from ${promo.name}. Valid ${(ent.validityDays ?? 14)} days.`,
    template: "PROMO_GRANTED", relatedType: "PROMOTION", relatedId: promo.id,
    dedupeKey: `PROMO-${promo.id}-${opts.accountId}`,
  });
  await audit({ actor: opts.actor, action: "PROMOTION_ALLOCATE", entityType: "Promotion", entityId: promo.id, after: { account: opts.accountId, entitlement: entitlement.id } });
  return { entitlementId: entitlement.id, grantedGb: (ent.dataMb ?? 0) / GB, requiresApproval: promo.approvalRequired };
}
