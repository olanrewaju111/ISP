// GET /api/mobile/wallet — wallet overview (UI-UX §6.8): balance clearly
// distinguished from data allowance, funding history, transaction detail.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const TAKE = 50;
    const wallet = await db.wallet.findUnique({
      where: { customerAccountId: ctx.account.id },
      include: { ledger: { orderBy: { createdAt: "desc" }, take: TAKE } },
    });
    // Sweep round 3: a staff-created account without a wallet used to 500
    // ("wallet missing" INTERNAL); it is an explained 404 now, and the ledger
    // page discloses truncation like the payments list always has.
    if (!wallet) throw new ApiError("NO_WALLET", "No wallet exists for this account yet — contact support", 404);
    return ok({
      // UI-UX 6.8: monetary funds are money; data allowance lives on subscriptions
      money: {
        balanceNaira: wallet.balance / 100,
        currency: wallet.currency,
        status: wallet.status,
        totalFundedNaira: wallet.totalFunded / 100,
        totalSpentNaira: wallet.totalSpent / 100,
      },
      dataAllowanceNote: "Data allowances are per subscription — see My Services. Wallet money is not data.",
      transactions: wallet.ledger.map((l) => ({
        id: l.id, direction: l.direction, amountNaira: l.amount / 100, balanceAfterNaira: l.balanceAfter / 100,
        type: l.type, reference: l.reference, note: l.note, createdAt: l.createdAt.toISOString(),
      })),
      truncated: wallet.ledger.length === TAKE,
    });
  });
}
