// L5 — Notification burst backpressure (Production Readiness Plan Table 9).
// Simultaneous threshold crossings across the estate: 50 subscriptions cross the 50%
// level at the same instant, evaluated three ways concurrently — 50 direct evaluateFup
// calls PLUS two full runFupSweep instances racing over the same rows (duplicate
// scheduler protection). Every crossing races on the FUPCounter lazy create
// (unique subscriptionId+periodKey) and on the notification dedupeKey.
// Acceptance: no lost notifications (exactly 50), no error escalation (every call
// resolves), all notifications SENT, exactly one counter per subscription.
import { db, TS, check, summary, firstAccount, createPolicyProduct, createSubs, cleanup } from "./lib";

const COUNT = 50;
const THRESHOLD = 10000;
const { runFupSweep, evaluateFup } = await import("../../../src/lib/fup");

console.log(`L5 notification burst: ${COUNT} simultaneous 50% crossings + 2 racing full sweeps over the same rows`);

const acct = await firstAccount();
const { policy, product } = await createPolicyProduct(`l5-${TS}`, { thresholdMb: THRESHOLD });
const subs = await createSubs({ tag: `l5${TS}`, count: COUNT, accountId: acct.id, productId: product.id, policyId: policy.id });
const subIds = subs.map((s) => s.subscriptionId);
const serviceIds = subs.map((s) => s.serviceId);

try {
  // set every subscription just past the 50% level, then cross simultaneously
  await db.subscription.updateMany({ where: { id: { in: subIds } }, data: { dataUsedMb: 6000, downloadUsedMb: 6000 } });
  const before = await db.notification.count({ where: { relatedId: { in: subIds } } });

  const t0 = performance.now();
  const results = await Promise.allSettled([
    ...subIds.map((id) => evaluateFup(id, `load-l5-${TS}`)),
    runFupSweep(`load-l5-${TS}-sweepA`),
    runFupSweep(`load-l5-${TS}-sweepB`),
  ]);
  const wallMs = performance.now() - t0;
  const rejected = results.filter((r) => r.status === "rejected");
  const sweepResults = results.slice(-2).filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<any>).value);

  const notifs = await db.notification.findMany({ where: { relatedId: { in: subIds }, template: "FUP_50" } });
  const allSent = notifs.every((n) => n.status === "SENT");
  const counters = await db.fUPCounter.findMany({ where: { subscriptionId: { in: subIds } } });
  const events = await db.fupEvent.count({ where: { subscriptionId: { in: subIds } } });

  check("zero error escalation under concurrent crossings", rejected.length === 0,
    `${results.length} concurrent calls (50 evaluateFup + 2 sweeps) all resolved in ${wallMs.toFixed(0)} ms, ${rejected.length} rejected`);
  check("no lost notifications — each crossing notified exactly once", notifs.length === COUNT && before === 0,
    `${notifs.length}/${COUNT} FUP_50 notifications despite 3 racing evaluators per subscription (dedupeKey unique)`);
  check("all notifications SENT (queue drained)", allSent, `all ${notifs.length} rows status=SENT, none PENDING/FAILED`);
  check("exactly one FUP counter per subscription despite create races", counters.length === COUNT,
    `${counters.length}/${COUNT} counters — concurrent lazy creates reconciled by the unique constraint + re-read`);
  check("threshold event recorded once per crossing", events === COUNT,
    `${events} THRESHOLD_NOTIFIED event rows for reconciliation (BR-037)`);
  check("duplicate sweeps are no-ops on notifications", sweepResults.length === 2 && sweepResults.every((r: any) => r.evaluated >= COUNT),
    `sweeps evaluated ${sweepResults.map((r: any) => r.evaluated).join(", ")} subs each; notification count unchanged by the second pass`);
} finally {
  await cleanup({ subIds, serviceIds, productIds: [product.id], policyIds: [policy.id] });
  console.log("fixtures removed (50 services/subscriptions, product, policy)");
}

summary("L5 notification burst backpressure");
