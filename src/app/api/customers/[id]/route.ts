// GET/PATCH /api/customers/[id] — customer detail with tabs data (UI/UX §4.4)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { maskVoucherCode } from "@/lib/format";
import { audit } from "@/lib/audit";
import { stripSecretsDeep } from "@/lib/redact";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requirePermission(req, "customers.read");
    const { id } = await ctx.params;
    const customer = await db.customer.findUnique({
      where: { id },
      include: {
        account: {
          include: {
            wallet: { include: { ledger: { orderBy: { createdAt: "desc" }, take: 15 } } },
            services: { include: { nasDevice: { select: { code: true, site: true } } }, orderBy: { createdAt: "asc" } },
            subscriptions: {
              include: { product: true, service: true, voucher: { select: { code: true } } },
              orderBy: { createdAt: "desc" },
            },
            payments: { orderBy: { createdAt: "desc" }, take: 10 },
            tickets: { orderBy: { createdAt: "desc" }, take: 10 },
            entitlements: { include: { promotion: { select: { name: true, code: true } } }, orderBy: { grantedAt: "desc" } },
          },
        },
      },
    });
    if (!customer) throw new ApiError("NOT_FOUND", "Customer not found", 404);
    // Security: mask voucher codes on redeemed subscriptions (last 6 digits
    // hidden) — full codes are only revealed on the post-sale receipt.
    const masked = {
      ...customer,
      account: customer.account
        ? {
            ...customer.account,
            subscriptions: (customer.account.subscriptions ?? []).map((s) => ({
              ...s,
              voucher: s.voucher ? { code: maskVoucherCode(s.voucher.code) } : null,
            })),
          }
        : customer.account,
    };
    // Security (sweep round 3): service rows embed radiusSecret (the PPPoE
    // password) and subscriptions embed whole service rows — both reached every
    // customers.read holder. Null the credential fields wherever they appear.
    const safe = stripSecretsDeep(masked);
    const openDuplicates = await db.customerDuplicate.findMany({
      where: { status: "OPEN", OR: [{ primaryId: id }, { duplicateId: id }] },
      include: { primary: { select: { code: true, name: true } }, duplicate: { select: { code: true, name: true } } },
    });
    return ok({ customer: safe, openDuplicates });
  });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission(req, "customers.write");
    const { id } = await ctx.params;
    const body = await req.json();
    const before = await db.customer.findUnique({ where: { id }, include: { account: { select: { id: true, status: true } } } });
    if (!before) throw new ApiError("NOT_FOUND", "Customer not found", 404);

    const CUSTOMER_STATUSES = ["ACTIVE", "SUSPENDED", "INACTIVE", "CLOSED"];
    const CUSTOMER_TYPES = ["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY", "HOTSPOT"];
    const data: Record<string, unknown> = {};
    for (const k of ["name", "email", "phone", "address", "area", "notes"] as const) {
      if (body[k] !== undefined) data[k] = String(body[k]).slice(0, 500);
    }
    if (body.type !== undefined) {
      const type = String(body.type).toUpperCase();
      if (!CUSTOMER_TYPES.includes(type)) throw new ApiError("VALIDATION", `type must be one of ${CUSTOMER_TYPES.join(", ")}`);
      data.type = type;
    }
    if (body.status !== undefined) {
      const status = String(body.status).toUpperCase();
      if (!CUSTOMER_STATUSES.includes(status)) throw new ApiError("VALIDATION", `status must be one of ${CUSTOMER_STATUSES.join(", ")}`);
      data.status = status;
    }
    if (body.email !== undefined) {
      const email = String(body.email).trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError("VALIDATION", "A valid email is required");
      const clash = await db.customer.findFirst({ where: { email, id: { not: id } } });
      if (clash) throw new ApiError("VALIDATION", "Another customer already uses this email");
      data.email = email;
    }
    if (body.verifiedPhone !== undefined) data.verifiedPhone = Boolean(body.verifiedPhone);
    if (body.verifiedEmail !== undefined) data.verifiedEmail = Boolean(body.verifiedEmail);
    // Customer identity, account status and portal-session revocation commit
    // together. Lock the same account/customer rows that customer login holds
    // FOR SHARE, so a racing login is either rejected or included in revocation.
    const customer = await db.$transaction(async (tx) => {
      if (body.status !== undefined && before.account) {
        if (process.env.DATABASE_URL?.startsWith("postgres")) {
          await tx.$queryRaw<Array<{ id: string }>>`SELECT ca."id" FROM "CustomerAccount" ca JOIN "Customer" c ON c."id" = ca."customerId" WHERE ca."id" = ${before.account.id} FOR UPDATE OF ca, c`;
        } else {
          await tx.customerAccount.findUnique({ where: { id: before.account.id }, select: { id: true } });
          await tx.customer.findUnique({ where: { id }, select: { id: true } });
        }
      }
      const updated = await tx.customer.update({ where: { id }, data });
      if (body.status !== undefined && before.account) {
        const status = String(body.status).toUpperCase();
        await tx.customerAccount.update({
          where: { id: before.account.id },
          data: { status: status === "ACTIVE" ? "ACTIVE" : "SUSPENDED" },
        });
        if (status !== "ACTIVE") {
          await tx.customerSession.updateMany({
            where: { revokedAt: null, portalUser: { customerAccountId: before.account.id } },
            data: { revokedAt: new Date() },
          });
        }
      }
      return updated;
    });
    await audit({ actor: user, action: "CUSTOMER_UPDATE", entityType: "Customer", entityId: id, before, after: data });
    return ok({ customer });
  });
}
