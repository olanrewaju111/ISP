// GET /api/reports/agents — HFX-ISP-RPT-001 §4.5: league table + exceptions + commission accrual.
// reports.view + agents.read. Region filter is accepted only if the caller's role
// genuinely holds agents.read (server-side scope, never client-trusted).
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { audit } from "@/lib/audit";
import { buildAgentsLeague } from "@/lib/reports/agents";
import { toCsv, csvResponse } from "@/lib/reports/csv";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "reports.view");
    await requirePermission(req, "agents.read");
    const url = new URL(req.url);
    const region = url.searchParams.get("region") || undefined;
    const section = url.searchParams.get("section");
    const format = url.searchParams.get("format");
    const from = new Date(url.searchParams.get("from") || Date.now() - 30 * 864e5);
    const to = new Date(url.searchParams.get("to") || Date.now());
    const report = await buildAgentsLeague(from, to, region);

    if (format === "csv") {
      const tables: Record<string, Record<string, unknown>[]> = {
        league: report.leagueTable as unknown as Record<string, unknown>[],
        stuck: report.exceptions.stuckStock as unknown as Record<string, unknown>[],
        expiry: report.exceptions.expiryExposure as unknown as Record<string, unknown>[],
        inactive: report.exceptions.inactiveSellers as unknown as Record<string, unknown>[],
        commission: report.commissionAccrual as unknown as Record<string, unknown>[],
      };
      const rows = (section && tables[section]) ? tables[section] : tables.league;
      await audit({ actor: user, action: "REPORT_EXPORT", entityType: "AgentsLeague", entityId: section ?? "league", after: { format: "csv", region: region ?? "all" } });
      return csvResponse(`agents-league-${section ?? "league"}`, toCsv(rows), `Agent league report ${region ? `region ${region}` : "all regions"}`);
    }
    return ok(report);
  });
}
