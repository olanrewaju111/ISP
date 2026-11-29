// GET/POST /api/subscriptions — FR-SUB-001..018 list & purchase
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, listPage, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { maskVoucherCode } from "@/lib/format";
import { purchaseSubscription } from "@/lib/subscription";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "subscriptions.read");
    const url = new URL(req.url);
    const q = url.searchParams.get("q")?.trim();
    const status = url.searchParams.get("status");
    const accountId = url.searchParams.get("accountId");
    const serviceId = url.searchParams.get("serviceId");
    const { page, pageSize, skip, take } = listPage(url.searchParams.get("page"), url.searchParams.get("pageSize"), 20, 100);

    const where: Record<string, unknown> = {};
    if (status && status !== "ALL") where.status = status;
    if (accountId) where.customerAccountId = accountId;
    if (serviceId) where.serviceId = serviceId;
    if (q) {
      where.OR = [
        { reference: { contains: q } },
        { service: { networkIdentity: { contains: q } } },
        { service: { name: { contains: q } } },
        { account: { customer: { name: { contains: q } } } },
        { product: { name: { contains: q } } },
      ];
    }
    const [total, subs] = await Promise.all([
      db.subscription.count({ where }),
      db.subscription.findMany({
        where,
        include: {
          product: { select: { name: true, code: true, category: true } },
          service: { select: { name: true, networkIdentity: true, status: true, locationText: true } },
          account: { include: { customer: { select: { name: true, code: true, area: true } } } },
          voucher: { select: { code: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
    ]);
    return ok({
      total, page, pageSize,
      subscriptions: subs.map((s) => ({
        id: s.id, reference: s.reference, status: s.status, source: s.source,
        product: s.product.name, productCode: s.product.code, category: s.product.category,
        service: s.service.name, networkIdentity: s.service.networkIdentity,
        customer: s.account.customer.name, customerCode: s.account.customer.code, area: s.account.customer.area,
        purchaseTime: s.purchaseTime, activationTime: s.activationTime,
        scheduledActivationTime: s.scheduledActivationTime, expiryTime: s.expiryTime,
        autoRenew: s.autoRenew, priceNaira: s.priceAtPurchase / 100,
        dataUsedGb: +(s.dataUsedMb / 1024).toFixed(1),
        dataAllowanceGb: s.dataAllowanceMb ? +(s.dataAllowanceMb / 1024).toFixed(1) : null,
        rolloverGb: +(s.rolloverMb / 1024).toFixed(1),
        rolloverExpiresAt: s.rolloverExpiresAt,
        fupState: s.fupState, promoDataGb: +(s.promoDataMb / 1024).toFixed(1),
        voucherCode: s.voucher?.code ? maskVoucherCode(s.voucher.code) : undefined, renewalAttempts: s.renewalAttempts,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "subscriptions.write");
    const body = await req.json();
    if (!body.serviceId || !body.productId) throw new ApiError("VALIDATION", "serviceId and productId are required");
    const mode = body.activationMode === "SCHEDULED" ? "SCHEDULED" : "NOW";
    const result = await purchaseSubscription({
      serviceId: String(body.serviceId),
      productId: String(body.productId),
      activationMode: mode,
      // Sweep round 3: a garbage scheduledActivationTime used to 500 in Prisma
      // (Invalid Date) — validated before it reaches the create.
      ...(body.scheduledActivationTime ? (() => {
        const d = new Date(String(body.scheduledActivationTime));
        if (Number.isNaN(d.getTime())) throw new ApiError("VALIDATION", "scheduledActivationTime must be a valid ISO date");
        return { scheduledActivationTime: d };
      })() : {}),
      autoRenew: Boolean(body.autoRenew),
      source: body.source === "PAYMENT" ? "PAYMENT" : body.source === "ADMIN_GRANT" ? "ADMIN_GRANT" : "WALLET",
      actor: user,
    });
    return ok(result, 201);
  });
}
