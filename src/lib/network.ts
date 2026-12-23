// Network/AAA helpers — FR-GW-001..008, FR-RAD-001..014, BR-020..025
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import { allocatePromoUsage } from "@/lib/promo-accounting";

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
  const reportedAt = opts.reportedAt ?? new Date();
  let claim: { subscriptionId: string | null; previousInputMb: number; previousOutputMb: number; anomaly?: string } | null = null;

  // Serialize updates per RadiusSession. The previous read/dedupe/create sequence
  // ran outside a transaction: two different cumulative Interim packets could
  // both read the same baseline and each apply overlapping usage. Serializable
  // isolation plus bounded retry makes the session counter row the CAS boundary.
  for (let attempt = 0; attempt < 5 && !claim; attempt++) {
    try {
      const result = await db.$transaction(async (tx) => {
        const session = await tx.radiusSession.findUnique({ where: { sessionKey: opts.sessionKey } });
        if (!session) return { kind: "missing" as const };
        if (session.status === "STOPPED" && opts.eventType !== "STOP") {
          return { kind: "late" as const, subscriptionId: session.subscriptionId };
        }

        const lastSameType = await tx.radiusAccounting.findFirst({
          where: { sessionId: session.id, eventType: opts.eventType },
          orderBy: { reportedAt: "desc" },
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
          orderBy: { reportedAt: "desc" },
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
              processed: false,
              anomaly: "OUT_OF_ORDER",
            },
          });
          return { kind: "stale" as const, subscriptionId: session.subscriptionId };
        }
        if (
          (opts.inputOctetsMb !== undefined && opts.inputOctetsMb < session.inputOctetsMb) ||
          (opts.outputOctetsMb !== undefined && opts.outputOctetsMb < session.outputOctetsMb)
        ) anomaly = "COUNTER_RESET";

        const nextInputMb = Math.max(session.inputOctetsMb, opts.inputOctetsMb ?? session.inputOctetsMb);
        const nextOutputMb = Math.max(session.outputOctetsMb, opts.outputOctetsMb ?? session.outputOctetsMb);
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

        return {
          kind: "processed" as const,
          subscriptionId: session.subscriptionId,
          // The session row is the committed cumulative-usage baseline.
          // Using the last-arriving event would double-charge after stale packets.
          previousInputMb: session.inputOctetsMb,
          previousOutputMb: session.outputOctetsMb,
          anomaly,
        };
      }, process.env.DATABASE_URL?.startsWith("file:") ? undefined : { isolationLevel: "Serializable" });

      if (result.kind === "missing") return { processed: false, anomaly: "SESSION_NOT_FOUND" };
      if (result.kind === "late") return { processed: false, anomaly: "LATE_EVENT_AFTER_STOP", subscriptionId: result.subscriptionId ?? undefined };
      if (result.kind === "stale") return { processed: false, anomaly: "OUT_OF_ORDER", subscriptionId: result.subscriptionId ?? undefined };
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

  // Update per-subscription usage (FR-USG-002, FR-SUB-012)
  if (claim.subscriptionId && opts.inputOctetsMb !== undefined) {
    const sub = await db.subscription.findUnique({ where: { id: claim.subscriptionId } });
    if (sub) {
      // Usage delta = new cumulative session counters minus what was already applied for this session
      const prevApplied = claim.previousInputMb;
      const deltaIn = Math.max(0, (opts.inputOctetsMb ?? 0) - prevApplied);
      const prevAppliedOut = claim.previousOutputMb;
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
