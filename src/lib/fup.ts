// FUP engine — FR-FUP-001..020, SRS 6.4 lifecycle, BR-026..038
// States: NOT_APPLICABLE | NORMAL | APPROACHING | THRESHOLD_REACHED | ENFORCEMENT_PENDING | RESTRICTED | RESTORED | EXCEPTION_APPLIED
import { db } from "@/lib/db";
import { newCorrelationId } from "@/lib/audit";
import { dispatchEnforcement } from "@/lib/gateway";
import { fingerprintLogValue, logEvent, logSpan } from "@/lib/observability";

export function periodKeyFor(policy: { period: string }, ref: Date = new Date()): string {
  // All period boundaries are UTC — the previous MONTHLY branch mixed server-local
  // getFullYear()/getMonth() into an otherwise-UTC scheme (boundaries shifted by TZ).
  if (policy.period === "DAILY") return ref.toISOString().slice(0, 10);
  if (policy.period === "WEEKLY") {
    const d = new Date(ref);
    const day = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - day);
    return `W-${d.toISOString().slice(0, 10)}`;
  }
  return `${ref.getUTCFullYear()}-${String(ref.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** FR-FUP-010/011/012: evaluate usage vs threshold, notify at configured levels, enforce on breach. */
async function evaluateFupInternal(subscriptionId: string, correlationId?: string): Promise<void> {
  const corr = correlationId ?? newCorrelationId("fup");
  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId },
    include: {
      fupPolicy: true,
      service: { select: { networkIdentity: true, nasDeviceId: true } },
    },
  });
  if (!sub || !sub.fupPolicy || !sub.fupPolicyId) return;
  const policy = sub.fupPolicy;

  const pk = periodKeyFor(policy);
  let counter = await db.fUPCounter.findUnique({
    where: { subscriptionId_periodKey: { subscriptionId, periodKey: pk } },
  });
  if (!counter) {
    try {
      counter = await db.fUPCounter.create({
        data: { subscriptionId, fupPolicyId: policy.id, periodKey: pk, usedMb: 0, state: "NORMAL" },
      });
    } catch {
      // Concurrent sweep/evaluation created it first (unique subscriptionId+periodKey) —
      // re-read instead of erroring: threshold crossings must never escalate (FR-FUP-006).
      counter = await db.fUPCounter.findUnique({
        where: { subscriptionId_periodKey: { subscriptionId, periodKey: pk } },
      });
      if (!counter) throw new Error("FUPCounter missing after race");
    }
  }
  // Cycle reset on new period (FR-FUP-005/12.5)
  if (counter.state === "RESTRICTED" || counter.state === "RESTORED") {
    // state recalculated from usage below
  }
  // dataUsedMb/downloadUsedMb/uploadUsedMb contain total traffic. Promo
  // counters are subsets. Exclude that subset by default; when the policy opts
  // in, count total traffic once (never add promo usage a second time).
  const measure = sub.fupPolicy.measure;
  const totalMeasuredMb = measure === "DOWNLOAD"
    ? sub.downloadUsedMb
    : measure === "UPLOAD"
      ? sub.uploadUsedMb
      : sub.dataUsedMb;
  const promoMeasuredMb = measure === "DOWNLOAD"
    ? sub.promoDownloadUsedMb
    : measure === "UPLOAD"
      ? sub.promoUploadUsedMb
      : sub.promoDataUsedMb;
  const usedMb = policy.promoDataCountsTowardFup
    ? Math.max(totalMeasuredMb, promoMeasuredMb) // supports legacy rows where promo was tracked separately
    : Math.max(0, totalMeasuredMb - promoMeasuredMb);
  const pct = Math.min(100, (usedMb / policy.thresholdMb) * 100);
  const thresholds = JSON.parse(policy.notifyThresholds || "[50,75,90,100]") as number[];

  const notified = JSON.parse(counter.notifiedLevels || "[]") as number[];
  const newNotified = [...notified];
  for (const t of thresholds) {
    if (pct >= t && !newNotified.includes(t)) {
      newNotified.push(t);
      await db.fupEvent.create({
        data: { policyId: policy.id, subscriptionId, correlationId: corr, type: t >= 100 ? "THRESHOLD_NOTIFIED" : "THRESHOLD_NOTIFIED", detail: `${t}% of ${policy.code} reached (${usedMb.toFixed(0)} MB of ${policy.thresholdMb} MB)`, createdAt: new Date() },
      });
      // BR-036: FUP notifications at 50/75/90/100 — 90%+ escalates to SMS via the
      // delivery engine (real provider when TERMII_API_KEY is set, honest FAILED row otherwise).
      const { sendNotification } = await import("@/lib/notifications");
      await sendNotification({
        audienceType: "CUSTOMER", customerAccountId: sub.customerAccountId,
        template: `FUP_${t}`, title: `${t}% of fair usage reached`,
        body: t >= 100
          ? "You have reached your fair usage limit. Speed is reduced per policy until your cycle resets."
          : `You have used ${t}% of your monthly fair usage allowance.`,
        channels: t >= 90 ? ["SMS"] : ["IN_APP"],
        dedupeKey: `FUP-${t}-${subscriptionId}-${pk}`,
        relatedType: "SUBSCRIPTION", relatedId: subscriptionId,
      }).catch(() => { /* dedupe skip */ });
    }
  }

  let newState = "NORMAL";
  // RESTRICTED is sticky while the breach persists (SRS 6.4): a re-evaluation above
  // 100% must not regress an already-enforced counter back to ENFORCEMENT_PENDING
  // (found by L4 sweep 2). A new period creates a fresh counter, which re-arms it.
  if (pct >= 100) newState = counter.state === "RESTRICTED" ? "RESTRICTED" : "ENFORCEMENT_PENDING";
  else if (pct >= 90) newState = "THRESHOLD_REACHED";
  else if (pct >= 50) newState = "APPROACHING";

  // Enforcement on breach (FR-FUP-012/013, BR-029/032) — fires on the TRANSITION into
  // restriction. Without the counter.state guard, every sweep would re-issue CoA
  // commands to subscriptions already RESTRICTED (found by L4: 125 enforcement rows
  // doubled to 250 across two sweeps). Re-enforcement after a RESTORED reset still
  // happens because restore sets the counter state away from RESTRICTED.
  if (newState === "ENFORCEMENT_PENDING" && policy.postAction !== "NONE" && !counter.exceptionApplied && counter.state !== "RESTRICTED") {
    if (policy.postAction === "THROTTLE" && policy.postSpeedKbps) {
      // Apply to every live RADIUS session. A subscription/service identity is
      // not a reliable RouterOS hotspot queue name; CoA must carry the actual
      // User-Name and original NAS Acct-Session-Id for each session.
      const sessions = await db.radiusSession.findMany({
        where: { subscriptionId, status: "ACTIVE" },
        select: { username: true, nasDeviceId: true, acctSessionId: true },
      });
      if (sessions.length === 0) {
        await db.fupEvent.create({ data: {
          policyId: policy.id, subscriptionId, correlationId: corr, type: "ENFORCEMENT_DEFERRED",
          detail: "No active RADIUS sessions. FUP restriction is applied to the next authorization; no live CoA was sent.",
          createdAt: new Date(),
        } });
        // buildAuthorizationAttributes enforces ENFORCEMENT_PENDING/RESTRICTED
        // on every subsequent login, so there is no live session to update.
        newState = "RESTRICTED";
      } else {
        const outcomes = await Promise.all(sessions.map((session) => dispatchEnforcement({
          subscriptionId, nasDeviceId: session.nasDeviceId, correlationId: corr,
          operation: "COA_SPEED_CHANGE", adapter: "RADIUS_COA",
          downloadKbps: policy.postSpeedKbps,
          uploadKbps: policy.postSpeedKbps,
          radiusUserName: session.username,
          acctSessionId: session.acctSessionId,
          networkIdentity: sub.service?.networkIdentity ?? null,
          detail: `Throttle ${session.username} to ${policy.postSpeedKbps} kbps per ${policy.code}`,
        })));
        for (const applied of outcomes) {
          await db.fupEvent.create({ data: {
            policyId: policy.id, subscriptionId, correlationId: corr,
            type: applied.status === "FAILED" ? "ENFORCEMENT_FAILED" : "ENFORCEMENT_APPLIED",
            detail: `${applied.adapter}: ${applied.detail}${applied.logPersisted === false ? " | EnforcementLog persistence failed; inspect server event" : ""}`, createdAt: new Date(),
          } });
        }
        // A partial failure keeps the counter pending so the next sweep retries.
        if (outcomes.every((applied) => applied.status === "SUCCESS")) newState = "RESTRICTED";
      }
    } else if (policy.postAction === "BLOCK") {
      const sessions = await db.radiusSession.findMany({
        where: { subscriptionId, status: "ACTIVE" },
        select: { username: true, nasDeviceId: true, acctSessionId: true },
      });
      if (sessions.length === 0) {
        await db.fupEvent.create({ data: {
          policyId: policy.id, subscriptionId, correlationId: corr, type: "ENFORCEMENT_DEFERRED",
          detail: "No active RADIUS sessions. BLOCK is enforced on the next authorization; no live Disconnect-Request was sent.",
          createdAt: new Date(),
        } });
        newState = "RESTRICTED";
      } else {
        const outcomes = await Promise.all(sessions.map((session) => dispatchEnforcement({
          subscriptionId, nasDeviceId: session.nasDeviceId, correlationId: corr,
          operation: "DISCONNECT", adapter: "RADIUS_COA",
          radiusUserName: session.username,
          acctSessionId: session.acctSessionId,
          networkIdentity: sub.service?.networkIdentity ?? null,
          detail: `Block ${session.username} per ${policy.code}`,
        })));
        for (const applied of outcomes) {
          await db.fupEvent.create({ data: {
            policyId: policy.id, subscriptionId, correlationId: corr,
            type: applied.status === "FAILED" ? "ENFORCEMENT_FAILED" : "ENFORCEMENT_APPLIED",
            detail: `${applied.adapter}: ${applied.detail}${applied.logPersisted === false ? " | EnforcementLog persistence failed; inspect server event" : ""}`, createdAt: new Date(),
          } });
        }
        if (outcomes.every((applied) => applied.status === "SUCCESS")) newState = "RESTRICTED";
      }
    }
  }
  // Restoration on reset/new cycle
  if (pct < 50 && (counter.state === "RESTRICTED")) {
    newState = "RESTORED";
    await db.fupEvent.create({ data: { policyId: policy.id, subscriptionId, correlationId: corr, type: "RESTORED", detail: "Usage below threshold after cycle reset", createdAt: new Date() } });
  }

  await db.fUPCounter.update({
    where: { id: counter.id },
    data: { usedMb, state: newState, notifiedLevels: JSON.stringify(newNotified), lastEvaluatedAt: new Date() },
  });
  await db.subscription.update({ where: { id: subscriptionId }, data: { fupState: newState } }).catch(() => { });
}


export async function evaluateFup(subscriptionId: string, correlationId?: string): Promise<void> {
  const corr = correlationId ?? newCorrelationId("fup");
  const subscriptionFingerprint = fingerprintLogValue(subscriptionId);
  return logSpan("worker", "fup.evaluate", { correlationId: corr, subscriptionFingerprint }, () =>
    evaluateFupInternal(subscriptionId, corr),
  );
}

/**
 * Accounting-tick FUP sweep — evaluates every active subscription with a policy.
 * Called by the processors runner; idempotent per period (notifiedLevels dedupe).
 */
async function runFupSweepInternal(correlationId?: string): Promise<{ evaluated: number; enforced: number; notified: number }> {
  const corr = correlationId ?? newCorrelationId("fup-sweep");
  // The sweep must cover the ENTIRE active estate (L4 scale: 500+ subscriptions), so
  // paginate with a cursor — a single take:200 page silently skipped the rest.
  const beforeNotifications = await db.notification.count();
  let evaluated = 0;
  let cursor: string | undefined;
  for (;;) {
    const subs = await db.subscription.findMany({
      where: { status: "ACTIVE", fupPolicyId: { not: null } },
      orderBy: { id: "asc" },
      take: 200,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: { id: true },
    });
    if (subs.length === 0) break;
    for (const s of subs) {
      await evaluateFup(s.id, corr);
    }
    evaluated += subs.length;
    if (subs.length < 200) break;
    cursor = subs[subs.length - 1].id;
  }
  const notified = (await db.notification.count()) - beforeNotifications;
  const enforced = await db.fupEvent.count({ where: { type: "ENFORCEMENT_APPLIED" } }) > 0 ? 1 : 0;
  return { evaluated, enforced, notified };
}

export async function runFupSweep(correlationId?: string): Promise<{ evaluated: number; enforced: number; notified: number }> {
  const corr = correlationId ?? newCorrelationId("fup-sweep");
  const started = Date.now();
  logEvent("info", "worker", "fup.sweep.started", { correlationId: corr });
  try {
    const result = await runFupSweepInternal(corr);
    logEvent("info", "worker", "fup.sweep.completed", { correlationId: corr, durationMs: Date.now() - started, ...result });
    return result;
  } catch (error) {
    logEvent("error", "worker", "fup.sweep.failed", { correlationId: corr, durationMs: Date.now() - started, errorName: error instanceof Error ? error.name : "unknown" });
    throw error;
  }
}
