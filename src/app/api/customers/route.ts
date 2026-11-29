// GET/POST /api/customers — FR-CUS-001..010
import { NextRequest } from "next/server";
import { requirePermission, requireUser, handle, ok, num, listPage, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { maxNumericSuffix } from "@/lib/sequence";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const url = new URL(req.url);
    // Agents have no customers.read — the Record Retail Sale flow only needs a
    // minimal buyer directory (name + account number) to attach a sale to an
    // account (FR-VCH-009). No PII beyond that, no wallet balances, no filters.
    if (user.role === "AGENT") {
      const rows = await db.customer.findMany({
        where: { status: "ACTIVE", account: { isNot: null } },
        select: { id: true, name: true, account: { select: { id: true, accountNumber: true } } },
        orderBy: { name: "asc" },
        take: Math.min(num(url.searchParams.get("pageSize"), 100), 200),
      });
      return ok({
        total: rows.length, page: 1, pageSize: rows.length,
        customers: rows.map((c) => ({
          id: c.id, name: c.name,
          accountId: c.account?.id, accountNumber: c.account?.accountNumber,
        })),
      });
    }
    await requirePermission(req, "customers.read");
    const q = url.searchParams.get("q")?.trim();
    const status = url.searchParams.get("status");
    const type = url.searchParams.get("type");
    const { page, pageSize, skip, take } = listPage(url.searchParams.get("page"), url.searchParams.get("pageSize"), 20, 100);

    const where: Record<string, unknown> = {};
    if (status && status !== "ALL") where.status = status;
    if (type && type !== "ALL") where.type = type;
    if (q) {
      where.OR = [
        { name: { contains: q } },
        { email: { contains: q } },
        { phone: { contains: q } },
        { code: { contains: q } },
        { area: { contains: q } },
      ];
    }
    const [total, customers] = await Promise.all([
      db.customer.count({ where }),
      db.customer.findMany({
        where,
        include: {
          account: { include: { _count: { select: { services: true, subscriptions: true } }, wallet: { select: { balance: true } } } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
    ]);
    return ok({
      total, page, pageSize,
      customers: customers.map((c) => ({
        id: c.id, code: c.code, name: c.name, type: c.type, email: c.email, phone: c.phone,
        area: c.area, status: c.status, verifiedPhone: c.verifiedPhone, verifiedEmail: c.verifiedEmail,
        createdAt: c.createdAt,
        accountNumber: c.account?.accountNumber, accountId: c.account?.id,
        services: c.account?._count.services ?? 0,
        subscriptions: c.account?._count.subscriptions ?? 0,
        walletBalanceNaira: (c.account?.wallet?.balance ?? 0) / 100,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "customers.write");
    const body = await req.json();
    const name = String(body.name ?? "").trim();
    if (!name) throw new ApiError("VALIDATION", "Customer name is required");
    const phone = String(body.phone ?? "").trim();

    // FR-CUS-008 duplicate detection
    const duplicates: { id: string; name: string; rule: string }[] = [];
    if (phone) {
      const byPhone = await db.customer.findFirst({ where: { phone } });
      if (byPhone) duplicates.push({ id: byPhone.id, name: byPhone.name, rule: "PHONE_EXACT" });
    }
    if (body.email) {
      const byEmail = await db.customer.findFirst({ where: { email: String(body.email).toLowerCase() } });
      if (byEmail) duplicates.push({ id: byEmail.id, name: byEmail.name, rule: "EMAIL_EXACT" });
    }
    const proceed = body.confirmDuplicate === true;
    if (duplicates.length > 0 && !proceed) {
      return ok({ duplicateWarning: duplicates, customer: null });
    }
    // Sweep round 3: an EXACT email match is not a "possible duplicate" — PATCH
    // forbids creating a clashing email, so create must not sneak one past the
    // confirmDuplicate override (create/update disagreement).
    const emailExact = duplicates.find((d) => d.rule === "EMAIL_EXACT");
    if (emailExact && proceed) {
      throw new ApiError("VALIDATION", `A customer already uses this exact email (${emailExact.name}) — edit the existing customer instead`);
    }

    const seq = await db.customer.count() + 1;
    // Type feeds eligibility matching (product serviceCategories, promotions) —
    // a free-text value silently breaks eligibility logic (L5 sweep finding).
    const CUSTOMER_TYPES = ["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY", "HOTSPOT"] as const;
    const type = String(body.type ?? "RESIDENTIAL").toUpperCase();
    if (!CUSTOMER_TYPES.includes(type as (typeof CUSTOMER_TYPES)[number])) {
      throw new ApiError("VALIDATION", `type must be one of ${CUSTOMER_TYPES.join(", ")}`);
    }
    // Sweep round 3: the create retries through P2002 (two clerks creating
    // customers concurrently raced count()+1 onto the unique code), and the seq
    // re-syncs from the highest issued suffix each attempt.
    let customer: Awaited<ReturnType<typeof db.customer.create>> | null = null;
    let _ignored: Awaited<ReturnType<typeof db.customerAccount.create>> | null = null;
    for (let attempt = 0; attempt < 5 && !customer; attempt++) {
      // §43: prefix-scoped scan + maxNumericSuffix — the take-12 string-desc
      // window degrades to a seq-reset whenever non-numeric HFX-C- siblings
      // crowd it (HFX-C-HOTSPOT walks the walk-in account into the top of the
      // window already); see src/lib/sequence.ts.
      const recent = await db.customer.findMany({
        where: { code: { startsWith: "HFX-C-" } },
        select: { code: true },
      });
      const lastSeq = maxNumericSuffix(recent, "HFX-C-");
      const useSeq = lastSeq + 1 + attempt;
      try {
        const pair = await db.$transaction(async (tx) => {
          const c = await tx.customer.create({
            data: {
              code: `HFX-C-${String(useSeq).padStart(4, "0")}`,
              name, type,
              email: body.email ? String(body.email).toLowerCase() : null,
              phone: phone || null, address: body.address ?? null, area: body.area ?? null,
              notes: body.notes ?? null,
              verifiedPhone: body.verifiedPhone ?? false, verifiedEmail: body.verifiedEmail ?? false,
            },
          });
          const acct = await tx.customerAccount.create({
            data: { accountNumber: `HFX-A-${String(useSeq).padStart(4, "0")}`, customerId: c.id },
          });
          await tx.wallet.create({ data: { customerAccountId: acct.id } });
          return [c, acct] as const;
        });
        customer = pair[0];
        _ignored = pair[1];
      } catch (err) {
        if ((err as { code?: string }).code !== "P2002") throw err;
      }
    }
    if (!customer) throw new ApiError("VALIDATION", "Could not allocate a customer code — try again", 503);

    for (const d of duplicates) {
      await db.customerDuplicate.create({ data: { primaryId: d.id, duplicateId: customer.id, matchRule: d.rule, status: "OPEN" } });
    }
    await audit({ actor: user, action: "CUSTOMER_CREATE", entityType: "Customer", entityId: customer.id, after: { name, type }, correlationId: undefined });
    return ok({ customer: { id: customer.id, code: customer.code, name: customer.name }, duplicateWarning: null }, 201);
  });
}
