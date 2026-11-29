// GET /api/wallets/[id] — wallet detail with ledger (FR-WAL-014/015)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requirePermission(req, "finance.read");
    const { id } = await ctx.params;
    const wallet = await db.wallet.findUnique({
      where: { id },
      include: {
        account: { include: { customer: { select: { name: true, code: true, type: true } } } },
        ledger: { orderBy: { createdAt: "desc" }, take: 50 },
        payments: { orderBy: { createdAt: "desc" }, take: 15 },
      },
    });
    if (!wallet) throw new ApiError("NOT_FOUND", "Wallet not found", 404);
    return ok({ wallet });
  });
}
