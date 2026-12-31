// POST /api/processors — run all background processors (Operations trigger)
// GET returns the last processor audit entries for observability.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { runAllProcessors } from "@/lib/processors";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { processorAuditSummary } from "@/lib/processor-audit";
import { logEvent } from "@/lib/observability";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "subscriptions.read");
    const runs = await db.auditLog.findMany({
      where: { action: { startsWith: "PROCESSOR_" } },
      orderBy: { createdAt: "desc" },
      take: 6,
    });
    return ok({
      runs: runs.map((r) => ({
        id: r.id, action: r.action, detail: r.afterJson ? JSON.parse(r.afterJson) : null,
        correlationId: r.correlationId, at: r.createdAt,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "subscriptions.write");
    const report = await runAllProcessors();
    await audit({
      actor: null, action: "PROCESSOR_CYCLE_RUN", entityType: "System", entityId: "processors",
      after: processorAuditSummary(report), source: "operations",
      correlationId: report.correlationId,
    }).catch(() => logEvent("error", "process", "processor.audit_write_failed", {
      action: "PROCESSOR_CYCLE_RUN",
      correlationId: report.correlationId,
    }));
    return ok(report);
  });
}
