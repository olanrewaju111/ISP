// GET/POST /api/wallets — FR-WAL-001..015 (list + funding via payment simulation)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError, moneySigned2dp } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "finance.read");
    const url = new URL(req.url);
    const q = url.searchParams.get("q")?.trim();
    const where: Record<string, unknown> = {};
    if (q) {
      where.OR = [
        { account: { accountNumber: { contains: q } } },
        { account: { customer: { name: { contains: q } } } },
        { account: { customer: { code: { contains: q } } } },
      ];
    }
    const wallets = await db.wallet.findMany({
      where,
      include: { account: { include: { customer: { select: { name: true, code: true, type: true, area: true } } } }, agent: { select: { code: true, businessName: true } } },
      orderBy: { balance: "desc" },
      take: 500, // sweep round 3: bounded list; the aggregate above stays whole-table
    });
    const agg = await db.wallet.aggregate({ _sum: { balance: true, totalFunded: true, totalSpent: true } });
    return ok({
      liabilitiesNaira: (agg._sum.balance ?? 0) / 100,
      totalFundedNaira: (agg._sum.totalFunded ?? 0) / 100,
      totalSpentNaira: (agg._sum.totalSpent ?? 0) / 100,
      wallets: wallets.map((w) => ({
        id: w.id, balanceNaira: w.balance / 100, status: w.status,
        // Owner-polymorphic wallets (Stage 3 A1): agent prepaid wallets carry the
        // agent identity; customer wallets keep the account projection.
        accountId: w.customerAccountId,
        accountNumber: w.account?.accountNumber ?? null,
        customer: w.agent ? `AGENT ${w.agent.code} ${w.agent.businessName}` : w.account?.customer.name ?? null,
        customerCode: w.agent ? w.agent.code : w.account?.customer.code ?? null,
        type: w.agent ? "AGENT_PREPAID" : w.account?.customer.type ?? null,
        area: w.agent ? "Agent channel" : w.account?.customer.area ?? null,
        totalFundedNaira: w.totalFunded / 100, totalSpentNaira: w.totalSpent / 100,
        updatedAt: w.updatedAt,
      })),
    });
  });
}

/**
 * Credit wallet — direct funding record via approved adjustment (permission-gated, FR-WAL-012).
 * FR-WAL-013/FR-PAY-008: negative adjustments (debits) and REVERSAL-type credits
 * require the elevated finance.refund permission and are fully audited.
 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.fund");
    const body = await req.json();
    if (!body.walletId || body.amountNaira === undefined) throw new ApiError("VALIDATION", "walletId and amountNaira are required");
    const signed = moneySigned2dp(body.amountNaira);
    if (signed === null) {
      throw new ApiError(
        "VALIDATION",
        "Amount must be non-zero, have at most 2 decimal places, and fit the wallet storage limit",
      );
    }
    const wallet = await db.wallet.findUnique({ where: { id: String(body.walletId) } });
    if (!wallet) throw new ApiError("NOT_FOUND", "Wallet not found", 404);

    const requestedType = String(body.type ?? "FUNDING").toUpperCase();
    const isNegative = signed < 0;
    // ANY negative signed amount moves money OUT of a customer wallet — it always
    // requires the elevated permission. The previous `isNegative && type !==
    // "FUNDING"` let a negative FUNDING through as an un-elevated ADJUSTMENT debit
    // (an unauthorized withdrawal primitive for finance.fund-only holders).
    const elevated = ["REFUND", "REVERSAL"].includes(requestedType) || isNegative;

    if (elevated) {
      const { hasRolePermission } = await import("@/lib/role-authorization");
      if (!(await hasRolePermission(user.role, "finance.refund"))) {
        throw new ApiError("FORBIDDEN", "Refunds, reversals and negative adjustments require the finance.refund permission", 403);
      }
    }

    const { creditWallet, adjustWallet } = await import("@/lib/wallet");
    // FR-PAY-004 / adversarial sweep: optional client idempotency key makes the
    // ledger reference deterministic, so a double-click or network retry credits
    // exactly once — the duplicate lands on the unique-reference guard and is
    // surfaced as an idempotent replay of the first result.
    const idemRaw = body.idempotencyKey !== undefined && body.idempotencyKey !== null ? String(body.idempotencyKey).trim().slice(0, 80) : "";
    const idem = idemRaw ? idemRaw.replace(/[^A-Za-z0-9._:-]/g, "-") : "";

    if (isNegative) {
      // Signed negative adjustment — the missing debit path (FR-WAL-013)
      const type = requestedType === "FUNDING" ? "ADJUSTMENT" : requestedType;
      const reference = idem ? `ADJ-${idem}` : undefined;
      if (reference) {
        const prior = await db.walletLedger.findUnique({ where: { reference } });
        if (prior) {
          const w = await db.wallet.findUnique({ where: { id: wallet.id } });
          return ok({ balanceNaira: (w?.balance ?? 0) / 100, idempotentReplay: true }, 200);
        }
      }
      const result = await adjustWallet({
        walletId: wallet.id, amount: signed,
        note: String(body.note ?? `${type.toLowerCase()} debit by ${user.name}`),
        actor: user, reference,
      });
      await audit({ actor: user, action: "WALLET_DEBIT_ADJUSTMENT", entityType: "Wallet", entityId: wallet.id, after: { amount: signed, type, balanceAfter: result.balanceAfter, reason: String(body.reason ?? "") } });
      return ok({ balanceNaira: result.balanceAfter }, 201);
    }

    const type = (["FUNDING", "ADJUSTMENT", "REFUND", "REVERSAL"].includes(requestedType) ? requestedType : "FUNDING") as "FUNDING" | "ADJUSTMENT" | "REFUND" | "REVERSAL";
    const reference = idem
      ? `${type.slice(0, 3).toUpperCase()}-${idem}`
      : `${type.slice(0, 3).toUpperCase()}-${Date.now().toString(36)}`;
    try {
      const result = await creditWallet({
        walletId: wallet.id, amount: signed,
        type,
        reference,
        note: String(body.note ?? `Manual ${type.toLowerCase()} by ${user.name}`),
        actor: user,
      });
      await audit({ actor: user, action: "WALLET_CREDIT", entityType: "Wallet", entityId: wallet.id, after: { amount: signed, type, balanceAfter: result.balanceAfter, reference } });
      return ok({ balanceNaira: result.balanceAfter }, 201);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "DUPLICATE_REFERENCE" || (err as { message?: string }).message?.includes("Unique constraint")) {
        // Idempotent replay: the credit already happened — return the wallet's
        // current balance without a second credit (FR-WAL-006).
        const w = await db.wallet.findUnique({ where: { id: wallet.id } });
        return ok({ balanceNaira: (w?.balance ?? 0) / 100, idempotentReplay: true }, 200);
      }
      throw err;
    }
  });
}
