// GET /api/mobile/wallet/statement — CSV wallet statement (FR-WAL-012-adjacent,
// sweep round 3 deepening). Ownership-scoped, hard-capped window (366 days) and
// row count (5000), Content-Disposition attachment so browsers download instead
// of navigating. The on-screen ledger (GET /api/mobile/wallet) stays the
// 50-row preview; this is the deep-history export.
import { NextRequest, NextResponse } from "next/server";
import { handle, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";

function csvEscape(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    const url = new URL(req.url);
    // Window: default 30 days back, hard-capped at 366 — a garbage value falls
    // back rather than 500ing (Invalid Date in Prisma was the round-3 pattern).
    const parseBound = (raw: string | null, dfltMs: number): Date => {
      if (!raw) return new Date(dfltMs);
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? new Date(dfltMs) : d;
    };
    const from = parseBound(url.searchParams.get("from"), Date.now() - 30 * 864e5);
    const to = parseBound(url.searchParams.get("to"), Date.now());
    if (from.getTime() > to.getTime()) throw new ApiError("VALIDATION", "from must not be after to");
    if (to.getTime() - from.getTime() > 366 * 864e5) {
      from.setTime(to.getTime() - 366 * 864e5);
    }
    const wallet = await db.wallet.findUnique({
      where: { customerAccountId: caller.account.id },
      select: { id: true, currency: true },
    });
    if (!wallet) throw new ApiError("NO_WALLET", "No wallet exists for this account yet — contact support", 404);
    const rows = await db.walletLedger.findMany({
      where: { walletId: wallet.id, createdAt: { gte: from, lte: to }, status: "COMMITTED" },
      orderBy: { createdAt: "asc" },
      take: 5000,
      select: { createdAt: true, direction: true, type: true, reference: true, amount: true, balanceAfter: true, note: true },
    });
    const header = "createdAt,direction,type,reference,amountNaira,balanceAfterNaira,note";
    const body = rows.map((r) => [
      r.createdAt.toISOString(),
      r.direction,
      r.type,
      r.reference,
      (r.amount / 100).toFixed(2),
      (r.balanceAfter / 100).toFixed(2),
      csvEscape(r.note),
    ].join(","));
    const csv = [header, ...body].join("\n");
    const filename = `myworldconnect-wallet-statement-${new Date().toISOString().slice(0, 10)}.csv`;
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  });
}
