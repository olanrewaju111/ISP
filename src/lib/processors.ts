// Background processor runner — Operations console trigger
// All processors are idempotent (FR-SUB-007, FR-REN-007, FR-RAD-008).
import { db } from "@/lib/db";
import { newCorrelationId, audit, auditInTx } from "@/lib/audit";
import { runActivationProcessor, runRenewalProcessor, runExpiryProcessor } from "@/lib/subscription";
import { simulateAccountingTick } from "@/lib/network";
import { runFupSweep } from "@/lib/fup";
import { runRolloverSweep } from "@/lib/rollover";
import { sendNotification } from "@/lib/notifications";
import { derivedSpendKobo } from "@/lib/advertising";
import { logEvent } from "@/lib/observability";

function safeProcessorLog(level: "info" | "warn" | "error", event: string, data: Record<string, unknown> = {}): void {
  try { logEvent(level, "process", event, data); } catch { /* logging must never affect processor outcomes */ }
}

export type ProcessorReport = {
  correlationId: string;
  activation: { activated: number };
  renewal: { attempted: number; renewed: number; failed: number };
  expiry: { expired: number };
  accounting: { sessions: number; usageAddedMb: number; anomalies: string[] };
  fup: { evaluated: number; enforced: number; notified: number };
  paymentExpiry: { expired: number };
  voucherExpiry: { expired: number };
  rolloverSweep: { forfeited: number; mb: number };
  ticketSla: { escalated: number };
  reportMaterialisation: { snapshots: number };
  adCampaignSweep: { endedExpired: number; endedExhausted: number };
};

/** FR-PAY-005: expire pending payments that passed the window. */
async function expireStalePayments(correlationId: string): Promise<{ expired: number }> {
  let windowMin = 30;
  const setting = await db.systemSetting.findUnique({ where: { key: "payment_expiry_minutes" } });
  if (setting) windowMin = parseInt(setting.value, 10) || 30;
  const cutoff = new Date(Date.now() - windowMin * 60000);
  const stale = await db.payment.findMany({
    where: { status: { in: ["INITIATED", "PENDING"] }, initiatedAt: { lt: cutoff } },
  });
  let expired = 0;
  for (const p of stale) {
    // Guarded terminal write: a verified webhook that landed between the fetch and
    // this update must win over the sweep (never expire a payment the provider settled).
    const done = await db.$transaction(async (tx) => {
      const changed = await tx.payment.updateMany({
        where: { id: p.id, status: { in: ["INITIATED", "PENDING"] } },
        data: { status: "EXPIRED", failureReason: "Payment window elapsed" },
      });
      if (changed.count !== 1) return 0;
      await auditInTx(tx, {
        actor: null, action: "PAYMENT_EXPIRED", entityType: "Payment", entityId: p.id,
        before: { status: p.status }, after: { status: "EXPIRED", reason: "PAYMENT_WINDOW_ELAPSED" },
        source: "processor", correlationId,
      });
      return changed.count;
    });
    expired += done;
    // Sweep round 3: an expired portal purchase releases its initiation-time
    // stock reservation — otherwise a stale RESERVED unit quietly shrinks the
    // sellable central stock until the voucher itself expires. The walk-in
    // promo redemption reserved with it frees up the same way.
    if (done === 1 && p.purpose.startsWith("VOUCHER_PURCHASE")) {
      const { releasePortalReservation, releaseWalkinReservation } = await import("@/lib/hotspot-purchase");
      const [portalRelease, walkinRelease] = await Promise.allSettled([
        releasePortalReservation(p.reference),
        releaseWalkinReservation(p.reference),
      ]);
      for (const [kind, result] of [["PORTAL", portalRelease], ["WALKIN", walkinRelease]] as const) {
        if (result.status === "rejected") {
          const errorName = result.reason instanceof Error ? result.reason.name : "UnknownError";
          await audit({
            actor: null, action: "PAYMENT_RESERVATION_RELEASE_FAILED", entityType: "Payment", entityId: p.id,
            after: { reason: "RESERVATION_RELEASE_FAILED", reservationType: kind, errorName },
            source: "processor", correlationId,
          }).catch(() => safeProcessorLog("error", "processor.audit_write_failed", { correlationId, action: "PAYMENT_RESERVATION_RELEASE_FAILED", reservationType: kind }));
          safeProcessorLog("error", "payment.reservation_release_failed", { correlationId, reservationType: kind, errorName });
        }
      }
    }
  }
  return { expired };
}

/** FR-VCH-011: expire vouchers past their expiry date (central + agent-owned). */
async function expireStaleVouchers(correlationId: string): Promise<{ expired: number }> {
  const stale = await db.voucher.findMany({
    where: { status: { in: ["AVAILABLE", "RESERVED", "PURCHASED", "ASSIGNED"] }, expiresAt: { lt: new Date() } },
    select: { id: true, status: true },
  });
  let expired = 0;
  for (const v of stale) {
    // The status transition, voucher transaction and audit row are atomic. A
    // concurrent redemption claim still wins through the guarded status update.
    const changed = await db.$transaction(async (tx) => {
      const done = await tx.voucher.updateMany({
        where: { id: v.id, status: { in: ["AVAILABLE", "RESERVED", "PURCHASED", "ASSIGNED"] } },
        data: { status: "EXPIRED" },
      });
      if (done.count === 0) return false;
      await tx.voucherTransaction.create({
        data: { voucherId: v.id, type: "EXPIRED", actor: "system", note: "Expiry sweep (FR-VCH-011)" },
      });
      await auditInTx(tx, {
        actor: null, action: "VOUCHER_EXPIRED", entityType: "Voucher", entityId: v.id,
        before: { status: v.status }, after: { status: "EXPIRED" },
        source: "processor", correlationId,
      });
      return true;
    });
    if (changed) expired++;
  }
  return { expired };
}

/** FR-SUP-007: SLA breach sweep — claim each ticket once before emitting side effects. */
async function runTicketSlaSweep(correlationId: string): Promise<{ escalated: number }> {
  const now = new Date();
  const breached = await db.supportTicket.findMany({
    where: { status: { in: ["OPEN", "IN_PROGRESS"] }, slaDueAt: { lt: now } },
    take: 100,
  });
  let escalated = 0;
  for (const t of breached) {
    // Claim + system message are atomic. Concurrent processor runs may both read
    // the ticket, but only one can move the still-overdue OPEN/IN_PROGRESS row.
    const claimed = await db.$transaction(async (tx) => {
      const done = await tx.supportTicket.updateMany({
        where: { id: t.id, status: { in: ["OPEN", "IN_PROGRESS"] }, slaDueAt: { lt: now } },
        data: { status: "ESCALATED" },
      });
      if (done.count !== 1) return false;
      await tx.ticketMessage.create({
        data: {
          ticketId: t.id, authorType: "SYSTEM", authorName: "SLA monitor",
          body: `SLA breach: this ${t.priority.toLowerCase()}-priority ticket passed its due time and has been escalated automatically (FR-SUP-007).`,
        },
      });
      return true;
    });
    if (!claimed) continue;
    escalated++;
    if (t.customerAccountId) {
      await sendNotification({
        audienceType: "CUSTOMER", customerAccountId: t.customerAccountId,
        title: `Ticket ${t.reference} escalated`,
        body: "Your ticket passed its service-level window and has been escalated to management for priority handling.",
        template: "TICKET_ESCALATED", relatedType: "TICKET", relatedId: t.id,
        dedupeKey: `TKT-SLA-${t.id}`, channels: ["IN_APP", "EMAIL"],
      }).catch(() => { /* best-effort */ });
    }
    await audit({ actor: null, action: "TICKET_SLA_ESCALATE", entityType: "SupportTicket", entityId: t.id, after: { slaDueAt: t.slaDueAt }, correlationId });
  }
  return { escalated };
}

/** BR-042 Stage-8: end LIVE campaigns whose effective window closed or whose
 *  budget is exhausted — a LIVE campaign can never serve past either gate. */
export async function runAdCampaignSweep(correlationId: string): Promise<{ endedExpired: number; endedExhausted: number }> {
  const now = new Date();
  const live = await db.advertisingCampaign.findMany({
    where: { status: "LIVE" },
    include: { placements: { select: { impressions: true, clicks: true } } },
  });
  let endedExpired = 0, endedExhausted = 0;
  for (const c of live) {
    let reason: string | null = null;
    if (c.endsAt && c.endsAt.getTime() <= now.getTime()) reason = "WINDOW_CLOSED";
    else if (c.budgetKobo !== null && derivedSpendKobo(c, c.placements) >= c.budgetKobo) reason = "BUDGET_EXHAUSTED";
    if (!reason) continue;
    // Guarded terminal write: an admin who raised the budget / extended the
    // window between fetch and update must win (never end a campaign that now
    // has headroom again).
    const fresh = await db.advertisingCampaign.findUnique({ where: { id: c.id }, include: { placements: { select: { impressions: true, clicks: true } } } });
    if (!fresh || fresh.status !== "LIVE") continue;
    const stillOver = reason === "WINDOW_CLOSED"
      ? !!fresh.endsAt && fresh.endsAt.getTime() <= now.getTime()
      : fresh.budgetKobo !== null && derivedSpendKobo(fresh, fresh.placements) >= fresh.budgetKobo;
    if (!stillOver) continue;
    const done = await db.advertisingCampaign.updateMany({ where: { id: c.id, status: "LIVE" }, data: { status: "ENDED" } });
    if (done.count === 0) continue;
    if (reason === "WINDOW_CLOSED") endedExpired++; else endedExhausted++;
    await audit({ actor: null, action: reason === "WINDOW_CLOSED" ? "AD_CAMPAIGN_AUTO_ENDED" : "AD_CAMPAIGN_BUDGET_EXHAUSTED", entityType: "AdvertisingCampaign", entityId: c.id, before: { status: "LIVE" }, after: { status: "ENDED", reason }, correlationId });
  }
  return { endedExpired, endedExhausted };
}

/** HFX-ISP-RPT-001 §7.3: materialise the report snapshots (league, finance integrity). */
async function runReportMaterialisation(correlationId: string): Promise<{ snapshots: number }> {
  const { buildAgentsLeague } = await import("@/lib/reports/agents");
  const { buildFinanceIntegrity } = await import("@/lib/reports/finance");
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const league = await buildAgentsLeague(from, now, undefined);
  const integrity = await buildFinanceIntegrity();
  await db.reportSnapshot.create({ data: { key: "AGENTS_LEAGUE", payload: JSON.stringify({ at: now, kpis: league.kpis, leagueTable: league.leagueTable, exceptions: league.exceptions }), createdBy: "processor" } });
  await db.reportSnapshot.create({ data: { key: "FINANCE_INTEGRITY", payload: JSON.stringify({ at: now, ...integrity }), createdBy: "processor" } });
  await audit({
    actor: null, action: "REPORT_SNAPSHOTS_MATERIALISED", entityType: "ReportSnapshot", entityId: correlationId,
    after: { keys: ["AGENTS_LEAGUE", "FINANCE_INTEGRITY"], count: 2 },
    source: "processor", correlationId,
  }).catch(() => safeProcessorLog("error", "processor.audit_write_failed", { correlationId, action: "REPORT_SNAPSHOTS_MATERIALISED" }));
  return { snapshots: 2 };
}

export async function runAllProcessors(): Promise<ProcessorReport> {
  const correlationId = newCorrelationId("ops");
  const startedAt = Date.now();
  const safeLog = (level: "info" | "error", event: string, data: Record<string, unknown> = {}) => safeProcessorLog(level, event, { correlationId, ...data });
  safeLog("info", "processor.run.started");
  try {
    // Sequential execution: SQLite serialises writes, concurrent processor chains
    // contend for the single writer lock (P1008 timeouts under Promise.all).
    const activation = await runActivationProcessor(correlationId);
    const renewal = await runRenewalProcessor(correlationId);
    const expiry = await runExpiryProcessor(correlationId);
    const accounting = await simulateAccountingTick(correlationId);
    const fup = await runFupSweep(correlationId);
    const paymentExpiry = await expireStalePayments(correlationId);
    const voucherExpiry = await expireStaleVouchers(correlationId);
    // Rollover grace sweep — after expiry banking so freshly banked balances are untouched
    // and only pools whose configured grace deadline has passed forfeit (FR-ROL).
    const rolloverSweep = await runRolloverSweep(correlationId);
    const ticketSla = await runTicketSlaSweep(correlationId);
    const adCampaignSweep = await runAdCampaignSweep(correlationId);
    let reportMaterialisation = { snapshots: 0 };
    try {
      reportMaterialisation = await runReportMaterialisation(correlationId);
    } catch (err) {
      const errorName = err instanceof Error ? err.name : "UnknownError";
      safeProcessorLog("error", "processor.report_materialisation_failed", { correlationId, errorName });
      await audit({
        actor: null, action: "REPORT_MATERIALISATION_FAILED", entityType: "ReportSnapshot", entityId: correlationId,
        after: { errorName }, source: "processor", correlationId,
      }).catch(() => safeProcessorLog("error", "processor.audit_write_failed", { correlationId, action: "REPORT_MATERIALISATION_FAILED" }));
    }
    const report = { correlationId, activation, renewal, expiry, accounting, fup, paymentExpiry, voucherExpiry, rolloverSweep, ticketSla, reportMaterialisation, adCampaignSweep };
    await audit({
      actor: null, action: "PROCESSOR_RUN_COMPLETED", entityType: "ProcessorRun", entityId: correlationId,
      after: report, source: "processor", correlationId,
    }).catch(() => safeProcessorLog("error", "processor.audit_write_failed", { correlationId, action: "PROCESSOR_RUN_COMPLETED" }));
    safeLog("info", "processor.run.completed", {
      durationMs: Date.now() - startedAt,
      activationCount: activation.activated,
      renewalAttempted: renewal.attempted,
      renewalFailed: renewal.failed,
      expiredSubscriptions: expiry.expired,
      accountingSessions: accounting.sessions,
      fupEvaluated: fup.evaluated,
      fupEnforced: fup.enforced,
      paymentExpired: paymentExpiry.expired,
      voucherExpired: voucherExpiry.expired,
      ticketEscalated: ticketSla.escalated,
      adCampaignsEnded: adCampaignSweep.endedExpired + adCampaignSweep.endedExhausted,
    });
    return report;
  } catch (err) {
    safeLog("error", "processor.run.failed", {
      durationMs: Date.now() - startedAt,
      errorName: err instanceof Error ? err.name : "UnknownError",
    });
    await audit({
      actor: null, action: "PROCESSOR_RUN_FAILED", entityType: "ProcessorRun", entityId: correlationId,
      after: { errorName: err instanceof Error ? err.name : "UnknownError" },
      source: "processor", correlationId,
    }).catch(() => safeProcessorLog("error", "processor.audit_write_failed", { correlationId, action: "PROCESSOR_RUN_FAILED" }));
    throw err;
  }
}
