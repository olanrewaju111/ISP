// Network/AAA helpers — FR-GW-001..008, FR-RAD-001..014, BR-020..025
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";

export { recordEnforcement } from "@/lib/enforcement";

/**
 * FR-RAD-004..009: process an accounting event (START/INTERIM/STOP) idempotently
 * and tolerate out-of-order records. Updates subscription usage + RADIUS session.
 * Returns { processed, anomaly }.
 */
export async function processAccountingEvent(opts: {
  sessionKey: string;
  eventType: "START" | "INTERIM" | "STOP";
  inputOctetsMb?: number;
  outputOctetsMb?: number;
  sessionTimeSec?: number;
  reportedAt?: Date;
  correlationId?: string;
}): Promise<{ processed: boolean; anomaly?: string; subscriptionId?: string }> {
  const corr = opts.correlationId ?? newCorrelationId("rad");
  const session = await db.radiusSession.findUnique({ where: { sessionKey: opts.sessionKey } });
  if (!session) return { processed: false, anomaly: "SESSION_NOT_FOUND" };
  // Late INTERIM/START after a STOP must not re-apply usage: the delta baseline below
  // reads the STOP row (eventType STOP → prevApplied = 0) and would re-apply the ENTIRE
  // session's counters a second time (found by the L5 sweep).
  if (session.status === "STOPPED" && opts.eventType !== "STOP") {
    return { processed: false, anomaly: "LATE_EVENT_AFTER_STOP", subscriptionId: session.subscriptionId ?? undefined };
  }

  const reportedAt = opts.reportedAt ?? new Date();
  // Idempotency (FR-RAD-008): a retransmitted packet repeats the same event type AND
  // the same cumulative counters — key dedupe on counters, not timestamps, because
  // reportedAt differs on every retransmission while the counters do not.
  const lastSameType = await db.radiusAccounting.findFirst({
    where: { sessionId: session.id, eventType: opts.eventType },
    orderBy: { reportedAt: "desc" },
  });
  if (
    lastSameType &&
    lastSameType.inputOctetsMb === (opts.inputOctetsMb ?? session.inputOctetsMb) &&
    lastSameType.outputOctetsMb === (opts.outputOctetsMb ?? session.outputOctetsMb) &&
    lastSameType.sessionTimeSec === (opts.sessionTimeSec ?? session.sessionTimeSec)
  ) {
    return { processed: false, anomaly: "DUPLICATE", subscriptionId: session.subscriptionId ?? undefined };
  }
  const existing = await db.radiusAccounting.findFirst({
    where: { sessionId: session.id, eventType: opts.eventType, reportedAt },
  });
  if (existing) return { processed: false, anomaly: "DUPLICATE", subscriptionId: session.subscriptionId ?? undefined };

  let anomaly: string | undefined;
  const last = await db.radiusAccounting.findFirst({
    where: { sessionId: session.id }, orderBy: { reportedAt: "desc" },
  });
  if (last && reportedAt < last.reportedAt) anomaly = "OUT_OF_ORDER"; // FR-RAD-009
  if (last && opts.inputOctetsMb !== undefined && opts.inputOctetsMb < last.inputOctetsMb) anomaly = anomaly ?? "COUNTER_RESET";

  await db.radiusAccounting.create({
    data: {
      sessionId: session.id, eventType: opts.eventType, acctUniqueId: opts.sessionKey,
      inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb,
      outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb,
      sessionTimeSec: opts.sessionTimeSec ?? session.sessionTimeSec,
      reportedAt, processed: true, anomaly: anomaly ?? null,
    },
  });

  if (opts.eventType === "STOP") {
    await db.radiusSession.update({
      where: { id: session.id },
      data: { status: "STOPPED", stoppedAt: reportedAt, lastUpdateAt: reportedAt, sessionTimeSec: opts.sessionTimeSec ?? session.sessionTimeSec, inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb, outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb },
    });
  } else {
    await db.radiusSession.update({
      where: { id: session.id },
      data: { lastUpdateAt: reportedAt, sessionTimeSec: opts.sessionTimeSec ?? session.sessionTimeSec, inputOctetsMb: opts.inputOctetsMb ?? session.inputOctetsMb, outputOctetsMb: opts.outputOctetsMb ?? session.outputOctetsMb },
    });
  }

  // Update per-subscription usage (FR-USG-002, FR-SUB-012)
  if (session.subscriptionId && opts.inputOctetsMb !== undefined) {
    const sub = await db.subscription.findUnique({ where: { id: session.subscriptionId } });
    if (sub) {
      // Usage delta = new cumulative session counters minus what was already applied for this session
      const prevApplied = last && last.eventType !== "STOP" ? last.inputOctetsMb : 0;
      const deltaIn = Math.max(0, (opts.inputOctetsMb ?? 0) - prevApplied);
      const prevAppliedOut = last && last.eventType !== "STOP" ? last.outputOctetsMb : 0;
      const deltaOut = Math.max(0, (opts.outputOctetsMb ?? 0) - prevAppliedOut);
      if (deltaIn > 0 || deltaOut > 0) {
        // Rollover-first attribution: banked unused data (inside its grace window) is
        // consumed before the paid allowance — expiring data never strands behind
        // fresh data. dataUsedMb stays TOTAL usage so FUP thresholds keep counting
        // everything; paid-allowance consumption = dataUsedMb − rolloverUsedMb.
        const now = new Date();
        const totalDelta = deltaIn + deltaOut;
        // Promo balances are consumed before rollover and paid allowance. The
        // subscription aggregate and each entitlement row are updated in one
        // transaction. CAS on the aggregate counters serializes simultaneous
        // accounting updates so two NAS sessions cannot spend the same bonus.
        await db.$transaction(async (tx) => {
          let committed = false;
          for (let attempt = 0; attempt < 5 && !committed; attempt++) {
            const current = await tx.subscription.findUnique({ where: { id: sub.id } });
            if (!current) throw new Error("SUBSCRIPTION_NOT_FOUND_DURING_ACCOUNTING");
            const entitlements = await tx.promotionalEntitlement.findMany({
              where: {
                subscriptionId: current.id, entitlementType: "DATA", status: "ACTIVE",
                AND: [
                  { dataMbUsed: { lt: 1e15 } },
                  { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                ],
              },
              orderBy: [{ grantedAt: "asc" }, { id: "asc" }],
            });
            const entitlementAvailable = entitlements.reduce(
              (sum, ent) => sum + Math.max(0, ent.dataMbGranted - ent.dataMbUsed), 0,
            );
            const promoAvailable = Math.min(
              Math.max(0, current.promoDataMb - current.promoDataUsedMb),
              entitlementAvailable,
            );
            const promoDraw = Math.min(totalDelta, promoAvailable);
            const promoDownloadDraw = totalDelta > 0 ? Number((promoDraw * deltaIn / totalDelta).toFixed(6)) : 0;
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
                downloadUsedMb: { increment: deltaIn },
                uploadUsedMb: { increment: deltaOut },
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
            let remainingPromo = promoDraw;
            for (const entitlement of entitlements) {
              if (remainingPromo <= 0.000001) break;
              const available = Math.max(0, entitlement.dataMbGranted - entitlement.dataMbUsed);
              const consume = Math.min(remainingPromo, available);
              if (consume <= 0) continue;
              const applied = await tx.promotionalEntitlement.updateMany({
                where: { id: entitlement.id, status: "ACTIVE", dataMbUsed: entitlement.dataMbUsed },
                data: { dataMbUsed: { increment: consume } },
              });
              if (applied.count !== 1) throw new Error("PROMOTIONAL_ENTITLEMENT_CONCURRENT_CHANGE");
              remainingPromo = Math.max(0, remainingPromo - consume);
            }
            if (remainingPromo > 0.000001) throw new Error("PROMOTIONAL_ENTITLEMENT_BALANCE_MISMATCH");
            committed = true;
          }
          if (!committed) throw new Error("CONCURRENT_SUBSCRIPTION_USAGE_UPDATE");
        });
        // FUP evaluation runs after usage updates (BR-020 prompt processing)
        // Runtime import avoids the network <-> fup module cycle
        const { evaluateFup } = await import("@/lib/fup");
        await evaluateFup(sub.id, corr);
      }
    }
  }
  return { processed: true, anomaly, subscriptionId: session.subscriptionId ?? undefined };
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
    const inMb = s.inputOctetsMb + mbPerTick;
    const outMb = s.outputOctetsMb + Math.round(mbPerTick * 0.15);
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
