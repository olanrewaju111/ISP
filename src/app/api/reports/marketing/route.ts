// GET /api/reports/marketing — HFX-ISP-RPT-001 §5.6: aggregate-only (BR-041).
// Promotion detail additionally requires promotions.read.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { hasRolePermission } from "@/lib/role-authorization";
import { buildMarketingReport } from "@/lib/reports/marketing";
import { toCsv, csvResponse } from "@/lib/reports/csv";
import { audit } from "@/lib/audit";
import { ApiError } from "@/lib/api";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "reports.view");
    const url = new URL(req.url);
    const wantsPromos = url.searchParams.get("promotions") !== "0";
    if (wantsPromos && !(await hasRolePermission(user.role, "promotions.read"))) {
      throw new ApiError("FORBIDDEN", "Promotion detail requires promotions.read", 403);
    }
    const from = new Date(url.searchParams.get("from") || Date.now() - 30 * 864e5);
    const to = new Date(url.searchParams.get("to") || Date.now());
    const report = await buildMarketingReport(from, to, {
      source: url.searchParams.get("source") || undefined,
      category: url.searchParams.get("category") || undefined,
      area: url.searchParams.get("area") || undefined,
    });
    if (url.searchParams.get("format") === "csv") {
      const section = url.searchParams.get("section") ?? "revenueByProduct";
      const map: Record<string, Record<string, unknown>[]> = {
        revenueByProduct: report.revenueByProduct as unknown as Record<string, unknown>[],
        channelMix: report.channelMix as unknown as Record<string, unknown>[],
        geoMix: report.geoMix as unknown as Record<string, unknown>[],
        promotions: report.promotions as unknown as Record<string, unknown>[],
        trend: report.trend as unknown as Record<string, unknown>[],
      };
      const rows = map[section] ?? map.revenueByProduct;
      await audit({ actor: user, action: "REPORT_EXPORT", entityType: "MarketingReport", entityId: section, after: { format: "csv" } });
      return csvResponse(`marketing-${section}`, toCsv(rows), "Marketing report — aggregate-only export, cohort counts carry no customer identifiers (BR-041)");
    }
    if (!wantsPromos) delete (report as { promotions?: unknown }).promotions;
    return ok(report);
  });
}
