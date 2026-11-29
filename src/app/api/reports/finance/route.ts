// GET /api/reports/finance — HFX-ISP-RPT-001 §6.8: finance.read + reports.view.
// Ledger CSV export filters to COMMITTED rows with the REVERSED flag so reversals
// never double-appear (§6.7); every export is audit-annotated (BR-039/040).
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { audit } from "@/lib/audit";
import { db } from "@/lib/db";
import { buildFinanceReport } from "@/lib/reports/finance";
import { toCsv, csvResponse } from "@/lib/reports/csv";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.read");
    await requirePermission(req, "reports.view");
    const url = new URL(req.url);
    const provider = url.searchParams.get("provider") || undefined;
    // Sweep round 3: from/to were fed straight into new Date — a garbage value
    // yielded Invalid Date (Prisma 500) and `from=1970` exported the whole
    // table. Invalid params fall back to the default window; the exportable
    // window is clamped to 366 days.
    const parseBound = (raw: string | null, dflt: number): Date => {
      if (!raw) return new Date(dflt);
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? new Date(dflt) : d;
    };
    const from = parseBound(url.searchParams.get("from"), Date.now() - 30 * 864e5);
    const to = parseBound(url.searchParams.get("to"), Date.now());
    const WINDOW_CAP_MS = 366 * 864e5;
    if (from.getTime() < to.getTime() - WINDOW_CAP_MS) {
      from.setTime(to.getTime() - WINDOW_CAP_MS);
    }
    if (from.getTime() > to.getTime()) {
      throw new ApiError("VALIDATION", "from must not be after to");
    }
    const report = await buildFinanceReport(from, to, provider);

    if (url.searchParams.get("format") === "csv") {
      const section = url.searchParams.get("section") ?? "ledger";
      if (section === "ledger") {
        const rows = await db.walletLedger.findMany({
          where: { createdAt: { gte: from, lte: to }, status: "COMMITTED" },
          orderBy: { createdAt: "asc" },
          select: { reference: true, direction: true, type: true, amount: true, balanceAfter: true, status: true, note: true, createdAt: true },
        });
        await audit({ actor: user, action: "REPORT_EXPORT", entityType: "FinanceReport", entityId: "ledger", after: { format: "csv", from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) } });
        return csvResponse("finance-ledger", toCsv(rows.map((r) => ({ ...r, amountNaira: r.amount / 100, createdAt: r.createdAt.toISOString() }))), "Wallet ledger export — COMMITTED rows only, reversals flagged so they never double-appear (report §6.7)");
      }
      if (section === "payments") {
        const rows = await db.payment.findMany({
          where: { initiatedAt: { gte: from, lte: to } },
          orderBy: { initiatedAt: "asc" },
          select: { reference: true, provider: true, providerRef: true, amount: true, status: true, purpose: true, initiatedAt: true, confirmedAt: true, failureReason: true },
        });
        await audit({ actor: user, action: "REPORT_EXPORT", entityType: "FinanceReport", entityId: "payments", after: { format: "csv" } });
        return csvResponse("finance-payments", toCsv(rows.map((r) => ({ ...r, amountNaira: r.amount / 100, initiatedAt: r.initiatedAt.toISOString(), confirmedAt: r.confirmedAt?.toISOString() ?? "" }))), "Payment register export (FR-PAY-007 reconciliation)");
      }
      await audit({ actor: user, action: "REPORT_EXPORT", entityType: "FinanceReport", entityId: section, after: { format: "csv" } });
      const tables: Record<string, Record<string, unknown>[]> = {
        recognition: report.revenueRecognition as unknown as Record<string, unknown>[],
        funnel: report.paymentFunnel as unknown as Record<string, unknown>[],
        providers: report.providerMix as unknown as Record<string, unknown>[],
        agents: report.agentWholesale as unknown as Record<string, unknown>[],
      };
      return csvResponse(`finance-${section}`, toCsv(tables[section] ?? []), "Finance report export (BR-039)");
    }
    return ok(report);
  });
}
