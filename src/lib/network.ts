// Network/AAA helpers — FR-GW-001..008, FR-RAD-001..014, BR-020..025
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import { allocatePromoUsage } from "@/lib/promo-accounting";

export { recordEnforcement } from "@/lib/enforcement";

export const MAX_ACCOUNTING_COUNTER_MB = 100 * 1024 * 1024; // 100 TiB per RADIUS session

/**
 * FR-RAD-004..009: process an accounting event (START/INTERIM/STOP) idempotently
 * and tolerate out-of-order records. Updates subscription usage + RADIUS session.
 * Returns { processed, anomaly }.
 */
/**
 * Convert a cumulative NAS counter into a monotonic session delta. A lower
 * counter on a newer packet is a counter epoch reset (typically NAS reboot or
 * counter restart): charge the new epoch's reported bytes and move the
 * baseline, rather than silently waiting for the old high-water mark again.
 * Missing attributes preserve the existing baseline and never imply reset.
 */
export function accountingCounterTransition(previousMb: number, reportedMb?: number): {
  valueMb: number; deltaMb: number; reset: boolean;
} {
  if (reportedMb === undefined) return { valueMb: previousMb, deltaMb: 0, reset: false };
  const next = Math.max(0, reportedMb);
  if (next < previousMb) return { valueMb: next, deltaMb: next, reset: true };
  return { valueMb: next, deltaMb: next - previousMb, reset: false };
}

export async function processAccountingEvent(opts: {
  sessionKey: string;
  eventType: "START" | "INTERIM" | "STOP";
  inputOctetsMb?: number;
  outputOctetsMb?: number;
  sessionTimeSec?: number;
  reportedAt?: Date;
  correlationId?: string;
}): Promise<{ processed: boolean; anomaly?: string; subscriptionId?: string }> {
  if (
    (opts.inputOctetsMb !== undefined &&
      (!Number.isFinite(opts.inputOctetsMb) || opts.inputOctetsMb < 0 || opts.inputOctetsMb > MAX_ACCOUNTING_COUNTER_MB)) ||
    (opts.outputOctetsMb !== undefined &&
      (!Number.isFinite(opts.outputOctetsMb) || opts.outputOctetsMb < 0 || opts.outputOctetsMb > MAX_ACCOUNTING_COUNTER_MB)) ||
    (opts.inputOctetsMb ?? 0) + (opts.outputOctetsMb ?? 0) > MAX_ACCOUNTING_COUNTER_MB
  ) {
    return { processed: false, anomaly: "COUNTER_IMPLAUSIBLE" };
  }
  if (opts.sessionTimeSec !== undefined &&
      (!Number.isSafeInteger(opts.sessionTimeSec) || opts.sessionTimeSec < 0 || opts.sessionTimeSec > 2147483647)) {
    return { processed: false, anomaly: "SESSION_TIME_INVALID" };
  }
  if (opts.reportedAt && !Number.isFinite(opts.reportedAt.getTime())) {
    return { processed: false, anomaly: "REPORTED_AT_INVALID" };
  }
  const corr = opts.correlationId ?? newCorrelationId("rad");
  const reportedAt = opts.reportedAt ?? new Date();
  let claim: { subscriptionId: string | null; anomaly?: string; usageChanged?: boolean } | null = null;

  // Serialize updates per RadiusSession. The previous read/dedupe/create sequence
  // ran outside a transaction: two different cumulative Interim packets could
  // both read the same baseline and each apply overlapping usage. Serializable
  // isolation plus bounded retry makes the session counter row the CAS boundary.
  for (let attempt = 0; attempt < 5 && !claim; attempt++) {
    try {
      const result = await db.$transaction(async (tx) => {
        const session = await tx.radiusSession.findUnique({ where: { sessionKey: opts.sessionKey } });
        if (!session) return { kind: "missing" as const };
        if (session.status === "STOPPED") {
          const terminalStop = await tx.radiusAccounting.findFirst({
            where: { sessionId: session.id, eventType: "STOP" },
            orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
          });
          const repeatsTerminalStop = opts.eventType === "STOP" && terminalStop &&
            terminalStop.inputOctetsMb === (opts.inputOctetsMb ?? session.inputOctetsMb) &&
            terminalStop.outputOctetsMb === (opts.outputOctetsMb ?? session.outputOctetsMb) &&
            terminalStop.sessionTimeSec === (opts.sessionTimeSec ?? session.sessionTimeSec);
          if (repeatsTerminalStop) {
            return { kind: "duplicate" as const, subscriptionId: session.subscriptionId };
          }
          return { kind: "late" as const, subscriptionId: session.subscriptionId };
        }

        if (opts.sessionTimeSec !== undefined && opts.sessionTimeSec < session.sessionTimeSec) {
          // Acct-Session-Time regressed within the same Acct-Unique-Session-Id.
          // This is either a delayed pre-reset packet or a NAS counter/session
          // reset. Do not guess an accounting epoch and risk charging old bytes
          // twice; persist the anomaly and require a fresh RADIUS session.
          await tx.radiusAccounting.create({
            data: {
              sessionId: session.id,
              eventType: opts.eventType,
              acctUniqueId: opts.sessionKey,
              inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb,
              outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb,
              sessionTimeSec: opts.sessionTimeSec,
              reportedAt,
              correlationId: corr,
              processed: false,
              anomaly: "SESSION_TIME_REGRESSION",
            },
          });
          return {
            kind: "stale" as const,
            anomaly: "SESSION_TIME_REGRESSION",
            subscriptionId: session.subscriptionId,
          };
        }

        const counterRegressed =
          (opts.inputOctetsMb !== undefined && opts.inputOctetsMb < session.inputOctetsMb) ||
          (opts.outputOctetsMb !== undefined && opts.outputOctetsMb < session.outputOctetsMb);
        if (counterRegressed && (opts.sessionTimeSec === undefined || opts.sessionTimeSec <= session.sessionTimeSec)) {
          // A lower counter is a new epoch only when NAS session time has
          // advanced. Otherwise it may be a delayed snapshot; charging it as a
          // reset would double-count old bytes. Fail closed and require a fresh
          // session/advanced session-time sample before accepting the new epoch.
          await tx.radiusAccounting.create({
            data: {
              sessionId: session.id,
              eventType: opts.eventType,
              acctUniqueId: opts.sessionKey,
              inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb,
              outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb,
              sessionTimeSec: opts.sessionTimeSec ?? session.sessionTimeSec,
              reportedAt,
              correlationId: corr,
              processed: false,
              anomaly: "COUNTER_RESET_UNCONFIRMED",
            },
          });
          return {
            kind: "stale" as const,
            anomaly: "COUNTER_RESET_UNCONFIRMED",
            subscriptionId: session.subscriptionId,
          };
        }

        const lastSameType = await tx.radiusAccounting.findFirst({
          where: { sessionId: session.id, eventType: opts.eventType },
          orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        });
        if (
          lastSameType &&
          lastSameType.inputOctetsMb === (opts.inputOctetsMb ?? session.inputOctetsMb) &&
          lastSameType.outputOctetsMb === (opts.outputOctetsMb ?? session.outputOctetsMb) &&
          lastSameType.sessionTimeSec === (opts.sessionTimeSec ?? session.sessionTimeSec)
        ) {
          return { kind: "duplicate" as const, subscriptionId: session.subscriptionId };
        }

        const existing = await tx.radiusAccounting.findFirst({
          where: { sessionId: session.id, eventType: opts.eventType, reportedAt },
        });
        if (existing) return { kind: "duplicate" as const, subscriptionId: session.subscriptionId };

        const last = await tx.radiusAccounting.findFirst({
          where: { sessionId: session.id },
          orderBy: [{ reportedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        });
        let anomaly: string | undefined;
        if (last && reportedAt < last.reportedAt) {
          // Persist the stale packet for audit, but never move the session's
          // cumulative counters backwards or apply usage from an older snapshot.
          await tx.radiusAccounting.create({
            data: {
              sessionId: session.id,
              eventType: opts.eventType,
              acctUniqueId: opts.sessionKey,
              inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb,
              outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb,
              sessionTimeSec: opts.sessionTimeSec ?? session.sessionTimeSec,
              reportedAt,
              correlationId: corr,
              processed: false,
              anomaly: "OUT_OF_ORDER",
            },
          });
          return { kind: "stale" as const, anomaly: "OUT_OF_ORDER", subscriptionId: session.subscriptionId };
        }
        const inputCounter = accountingCounterTransition(session.inputOctetsMb, opts.inputOctetsMb);
        const outputCounter = accountingCounterTransition(session.outputOctetsMb, opts.outputOctetsMb);
        if (inputCounter.reset || outputCounter.reset) anomaly = "COUNTER_RESET";

        const nextInputMb = inputCounter.valueMb;
        const nextOutputMb = outputCounter.valueMb;
        const nextSessionTimeSec = Math.max(session.sessionTimeSec, opts.sessionTimeSec ?? session.sessionTimeSec);

        await tx.radiusAccounting.create({
          data: {
            sessionId: session.id,
            eventType: opts.eventType,
            acctUniqueId: opts.sessionKey,
            inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb,
            outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb,
            sessionTimeSec: opts.sessionTimeSec ?? session.sessionTimeSec,
            reportedAt,
            correlationId: corr,
            processed: true,
            anomaly: anomaly ?? null,
          },
        });

        if (opts.eventType === "STOP") {
          await tx.radiusSession.update({
            where: { id: session.id },
            data: {
              status: "STOPPED", stoppedAt: reportedAt, lastUpdateAt: reportedAt,
              sessionTimeSec: nextSessionTimeSec,
              inputOctetsMb: nextInputMb,
              outputOctetsMb: nextOutputMb,
            },
          });
        } else {
          await tx.radiusSession.update({
            where: { id: session.id },
            data: {
              lastUpdateAt: reportedAt,
              sessionTimeSec: nextSessionTimeSec,
              inputOctetsMb: nextInputMb,
              outputOctetsMb: nextOutputMb,
            },
          });
        }

        // Apply subscriber usage in this SAME transaction as the accounting
        // event and session counters. A crash/rollback can therefore commit
        // neither side, rather than advancing counters while losing the charge.
        let usageChanged = false;
        if (session.subscriptionId && (inputCounter.deltaMb > 0 || outputCounter.deltaMb > 0)) {
          // MikroTik/RADIUS semantics: Acct-Input-Octets are bytes
          // received FROM the client (subscriber upload); Acct-Output-Octets
          // are bytes sent TO the client (subscriber download).
          const uploadDelta = inputCounter.deltaMb;
          const downloadDelta = outputCounter.deltaMb;
          const totalDelta = uploadDelta + downloadDelta;
          const now = new Date();
          let committed = false;

          for (let usageAttempt = 0; usageAttempt < 5 && !committed; usageAttempt++) {
            const current = await tx.subscription.findUnique({ where: { id: session.subscriptionId } });
            if (!current) throw new Error("SUBSCRIPTION_NOT_FOUND_DURING_ACCOUNTING");
            const entitlements = await tx.promotionalEntitlement.findMany({
              where: {
                subscriptionId: current.id, entitlementType: "DATA", status: "ACTIVE",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              orderBy: [{ grantedAt: "asc" }, { id: "asc" }],
            });
            const promoAllocation = allocatePromoUsage(
              totalDelta,
              Math.max(0, current.promoDataMb - current.promoDataUsedMb),
              entitlements.map((ent) => ({ id: ent.id, grantedMb: ent.dataMbGranted, usedMb: ent.dataMbUsed })),
            );
            const promoDraw = promoAllocation.totalMb;
            const promoDownloadDraw = totalDelta > 0 ? Number((promoDraw * downloadDelta / totalDelta).toFixed(6)) : 0;
            const promoUploadDraw = Number((promoDraw - promoDownloadDraw).toFixed(6));
            const rollAvail = current.rolloverExpiresAt && current.rolloverExpiresAt.getTime() > now.getTime()
              ? Math.max(0, current.rolloverMb - current.rolloverUsedMb)
              : 0;
            const rollDraw = Math.min(Math.max(0, totalDelta - promoDraw), rollAvail);
            const changed = await tx.subscription.updateMany({
              where: {
                id: current.id, dataUsedMb: current.dataUsedMb,
                promoDataUsedMb: current.promoDataUsedMb,
                rolloverUsedMb: current.rolloverUsedMb,
              },
              data: {
                downloadUsedMb: { increment: downloadDelta },
                uploadUsedMb: { increment: uploadDelta },
                dataUsedMb: { increment: totalDelta },
                ...(promoDraw > 0 ? {
                  promoDataUsedMb: { increment: promoDraw },
                  promoDownloadUsedMb: { increment: promoDownloadDraw },
                  promoUploadUsedMb: { increment: promoUploadDraw },
                } : {}),
                ...(rollDraw > 0 ? { rolloverUsedMb: { increment: rollDraw } } : {}),
              },
            });
            if (changed.count !== 1) continue;
            for (const draw of promoAllocation.draws) {
              const entitlement = entitlements.find((row) => row.id === draw.id);
              if (!entitlement) throw new Error("PROMOTIONAL_ENTITLEMENT_NOT_FOUND");
              const applied = await tx.promotionalEntitlement.updateMany({
                where: { id: entitlement.id, status: "ACTIVE", dataMbUsed: entitlement.dataMbUsed },
                data: { dataMbUsed: { increment: draw.amountMb } },
              });
              if (applied.count !== 1) throw new Error("PROMOTIONAL_ENTITLEMENT_CONCURRENT_CHANGE");
            }
            committed = true;
            usageChanged = true;
          }
          if (!committed) throw new Error("CONCURRENT_SUBSCRIPTION_USAGE_UPDATE");
        }

        return {
          kind: "processed" as const,
          subscriptionId: session.subscriptionId,
          anomaly,
          usageChanged,
        };
      }, process.env.DATABASE_URL?.startsWith("file:") ? undefined : { isolationLevel: "Serializable" });

      if (result.kind === "missing") return { processed: false, anomaly: "SESSION_NOT_FOUND" };
      if (result.kind === "late") return { processed: false, anomaly: "LATE_EVENT_AFTER_STOP", subscriptionId: result.subscriptionId ?? undefined };
      if (result.kind === "stale") return { processed: false, anomaly: result.anomaly ?? "OUT_OF_ORDER", subscriptionId: result.subscriptionId ?? undefined };
      if (result.kind === "duplicate") return { processed: false, anomaly: "DUPLICATE", subscriptionId: result.subscriptionId ?? undefined };
      claim = result;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "P2002") return { processed: false, anomaly: "DUPLICATE" };
      if (code === "P2034") continue; // serialization/deadlock conflict; re-read the baseline
      throw err;
    }
  }
  if (!claim) return { processed: false, anomaly: "CONCURRENT_ACCOUNTING_UPDATE" };

  // FUP is a post-commit side effect. Usage itself is already durable and
  // atomic with the RADIUS event. The authenticated Compose fup-reconcile worker
  // repeats the full active-subscription sweep every 60 seconds, recovering a
  // failed immediate evaluation without relying on another subscriber packet.
  if (claim.usageChanged && claim.subscriptionId) {
    const { evaluateFup } = await import("@/lib/fup");
    await evaluateFup(claim.subscriptionId, corr);
  }
  return { processed: true, anomaly: claim.anomaly, subscriptionId: claim.subscriptionId ?? undefined };
}

/**
 * Simulated Interim-Update tick (default 300s per BR-021): advances every active
 * session's counters and pushes accounting through the processing path.
 */
export async function simulateAccountingTick(correlationId?: string): Promise<{ sessions: number; usageAddedMb: number; anomalies: string[] }> {
  const corr = correlationId ?? newCorrelationId("tick");
  const { evaluateFup } = await import("@/lib/fup");
  const sessions = await db.radiusSession.findMany({
    where: { status: "ACTIVE" },
    include: { subscription: { include: { product: true, fupPolicy: true } } },
  });
  let usageAdded = 0;
  const anomalies: string[] = [];
  for (const s of sessions) {
    // Average household throughput ~ scaled by product speed; deterministic-ish jitter
    const dlKbps = s.subscription?.product.downloadKbps ?? 10240;
    const mbPerTick = Math.max(2, Math.round((dlKbps * 300) / 8 / 1024 / 10)); // ~10% duty cycle
    // The simulated dlKbps is subscriber download: it increments
    // Acct-Output-Octets (bytes sent TO the client). A smaller return path
    // increments Acct-Input-Octets (subscriber upload).
    const inMb = s.inputOctetsMb + Math.round(mbPerTick * 0.15);
    const outMb = s.outputOctetsMb + mbPerTick;
    const sessionTime = s.sessionTimeSec + 300;
    usageAdded += mbPerTick;
    const r = await processAccountingEvent({
      sessionKey: s.sessionKey, eventType: "INTERIM", inputOctetsMb: inMb, outputOctetsMb: outMb,
      sessionTimeSec: sessionTime, correlationId: corr,
    });
    if (r.anomaly) anomalies.push(`${s.sessionKey}: ${r.anomaly}`);
  }
  return { sessions: sessions.length, usageAddedMb: usageAdded, anomalies };
}
