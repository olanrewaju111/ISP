import { describe, expect, test } from "bun:test";
import { processorAuditSummary } from "../../../src/lib/processor-audit";
import type { ProcessorReport } from "../../../src/lib/processors";

const report: ProcessorReport = {
  correlationId: "ops-test",
  activation: { activated: 1 },
  renewal: { attempted: 2, renewed: 1, failed: 1 },
  expiry: { expired: 0 },
  accounting: {
    sessions: 2,
    usageAddedMb: 42,
    anomalies: ["session-secret-identifier: OUT_OF_ORDER", "another-session: COUNTER_RESET_UNCONFIRMED"],
  },
  fup: { evaluated: 2, enforced: 1, notified: 1 },
  paymentExpiry: { expired: 0 },
  voucherExpiry: { expired: 0 },
  rolloverSweep: { forfeited: 0, mb: 0 },
  ticketSla: { escalated: 0 },
  reportMaterialisation: { snapshots: 2 },
  adCampaignSweep: { endedExpired: 0, endedExhausted: 0 },
};

describe("processor audit summary", () => {
  test("retains aggregate counts without persisting session-level anomaly identifiers", () => {
    const summary = processorAuditSummary(report);
    expect(summary.accounting).toEqual({ sessions: 2, usageAddedMb: 42, anomalyCount: 2 });
    expect(JSON.stringify(summary)).not.toContain("session-secret-identifier");
    expect(JSON.stringify(summary)).not.toContain("another-session");
  });

  test("does not mutate or alter the immediate processor report", () => {
    const summary = processorAuditSummary(report);
    expect(report.accounting.anomalies).toHaveLength(2);
    expect(summary.correlationId).toBe(report.correlationId);
    expect(summary.activation).toEqual(report.activation);
  });
});
