import type { ProcessorReport } from "@/lib/processors";

/**
 * Keep high-cardinality accounting session identifiers out of the durable audit
 * log. The full report remains available to the immediate Operations response;
 * the audit history stores only the aggregate anomaly count.
 */
export function processorAuditSummary(report: ProcessorReport) {
  const { anomalies, ...accounting } = report.accounting;
  return {
    ...report,
    accounting: {
      ...accounting,
      anomalyCount: anomalies.length,
    },
  };
}
