// GET /api/reports/agent — HFX-ISP-RPT-001 §3.5.
// Self-scoped for AGENT (agent.portal); AGENT_MANAGER / SUPER_ADMIN may drill into
// another agent with ?agentId= (scoped on behalf of the manager). CSV export per
// section writes an audit entry (BR-040).
//
// Adversarial sweep (agent round): `?from=banana` used to build an Invalid Date
// that 500'd inside Prisma, groupBy was free text, inverted ranges and
// multi-year windows reached the database raw, and a bogus manager agentId
// 500'd (bare Error). All now 400 INVALID_PARAM / 404 NOT_FOUND with reasons.
import { NextRequest } from "next/server";
import { requireUser, requirePermission, handle, ok, ApiError } from "@/lib/api";
import { hasRolePermission } from "@/lib/role-authorization";
import { audit } from "@/lib/audit";
import { parseAgentReportRange } from "@/lib/agent-params";
import { buildAgentReport } from "@/lib/reports/agent";
import { toCsv, csvResponse } from "@/lib/reports/csv";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (user.role === "AGENT") await requirePermission(req, "agent.portal");
    const url = new URL(req.url);
    const section = url.searchParams.get("section");
    const format = url.searchParams.get("format");

    // Range/groupBy validation runs BEFORE the authz scoping decision
    // (parseMonthsParam house pattern: params first, then ownership).
    const range = parseAgentReportRange(
      url.searchParams.get("from"),
      url.searchParams.get("to"),
      url.searchParams.get("groupBy"),
    );
    if (!range.ok) throw new ApiError("INVALID_PARAM", range.reason, 400);
    const { from, to, groupBy } = range.value;

    // Scope resolution: agents may only ever see themselves
    const isManager = (await hasRolePermission(user.role, "agents.read")) || (await hasRolePermission(user.role, "reports.view"));
    let agentId = user.agentId ?? "";
    const requested = url.searchParams.get("agentId");
    if (requested && isManager && requested !== agentId) {
      await requirePermission(req, "agents.read");
      agentId = requested;
    }
    if (!agentId) throw new ApiError("NO_AGENT", "Session is not linked to an agent", 403);

    const report = await buildAgentReport(agentId, from, to, groupBy);

    if (format === "csv") {
      const tables: Record<string, Record<string, unknown>[]> = {
        purchases: report.purchases.rows,
        sales: report.sales.rows,
        stock: report.stock.rows,
        redemption: report.redemption,
        revenue: report.revenue,
        margin: report.margin,
        transactions: report.transactions,
      };
      const rows = (section && tables[section]) ? tables[section] : report.sales.rows;
      const name = `agent-report-${report.agent.code}-${section ?? "sales"}`;
      await audit({ actor: user, action: "REPORT_EXPORT", entityType: "AgentReport", entityId: agentId, after: { section: section ?? "sales", format: "csv" } });
      return csvResponse(name, toCsv(rows), `Agent sales report for ${report.agent.code} — masked voucher codes (BR-041), kobo rendered as naira`);
    }
    return ok(report);
  });
}
