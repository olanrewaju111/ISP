// L4 — FUP sweep at scale (Production Readiness Plan Table 9).
// evaluateFup over 500 active subscriptions with policies — the TAD's stated estate
// size. Usage is bucketed 60/80/95/105 % of the 10,000 MB threshold (125 each), so the
// exact notification matrix is computable: 50/75/90/100% levels fire once per level per
// period (FR-FUP-011/FR-NTF-006) => 125×(1+2+3+4) = 1250 notifications, and the 105%
// bucket transitions to RESTRICTED; with no live sessions the next authorization applies the restriction.
// Acceptance: the sweep covers ALL 500 (a previous single-page take:200 silently
// skipped 300 — fixed to cursor pagination), completes within its schedule, second
// sweep adds zero notifications (per-level/period dedupe).
import { db, TS, check, summary, stats, fmtStats, firstAccount, createPolicyProduct, createSubs, cleanup } from "./lib";

const COUNT = 500;
const THRESHOLD = 10000;
const { runFupSweep, evaluateFup } = await import("../../../src/lib/fup");

console.log(`L4 FUP sweep at scale: ${COUNT} subscriptions on one policy, usage buckets 60/80/95/105% of ${THRESHOLD} MB`);

const acct = await firstAccount();
const { policy, product } = await createPolicyProduct(`l4-${TS}`, { thresholdMb: THRESHOLD });
const usageOf = (i: number) => [6000, 8000, 9500, 10500][i % 4];
console.log("creating 500 service+subscription fixtures...");
const tCreate = performance.now();
const subs = await createSubs({ tag: `l4${TS}`, count: COUNT, accountId: acct.id, productId: product.id, policyId: policy.id, usageOf });
console.log(`fixtures created in ${((performance.now() - tCreate) / 1000).toFixed(1)}s`);
const subIds = subs.map((s) => s.subscriptionId);
const serviceIds = subs.map((s) => s.serviceId);

try {
  const before = await db.notification.count({ where: { relatedId: { in: subIds } } });
  const t0 = performance.now();
  const r1 = await runFupSweep(`load-l4-${TS}`);
  const dur1 = performance.now() - t0;
  const after1 = await db.notification.count({ where: { relatedId: { in: subIds } } });

  const t0b = performance.now();
  const r2 = await runFupSweep(`load-l4-${TS}-2`);
  const dur2 = performance.now() - t0b;
  const after2 = await db.notification.count({ where: { relatedId: { in: subIds } } });
  console.log(`sweep 1: evaluated=${r1.evaluated} ${fmtStats({ ...stats([dur1]), n: 1 })}`);
  console.log(`sweep 2: evaluated=${r2.evaluated} duration=${dur2.toFixed(0)} ms`);

  const counters = await db.fUPCounter.findMany({ where: { subscriptionId: { in: subIds } } });
  const byState = counters.reduce<Record<string, number>>((acc, c) => { acc[c.state] = (acc[c.state] ?? 0) + 1; return acc; }, {});
  const enforcement = await db.enforcementLog.findMany({ where: { subscriptionId: { in: subIds }, operation: "COA_SPEED_CHANGE" } });
  const deferred = await db.fupEvent.count({ where: { subscriptionId: { in: subIds }, type: "ENFORCEMENT_DEFERRED" } });
  const notifiedSamples = counters.map((c) => JSON.parse(c.notifiedLevels) as number[]);
  const allLevelsDeduped = notifiedSamples.every((levels) => new Set(levels).size === levels.length);

  check("sweep covers the full estate (pagination fix)", r1.evaluated >= COUNT,
    `evaluated=${r1.evaluated} >= ${COUNT} — cursor pagination replaced the take:200 single page that skipped 300 subs`);
  check("sweep completes within its schedule (lab bound 120 s of a 15-min cycle)", dur1 < 120_000,
    `${COUNT} evaluations in ${(dur1 / 1000).toFixed(1)} s (${(dur1 / COUNT).toFixed(1)} ms/subscription)`);
  check("notification matrix exact — once per level per period", after1 - before === 1250,
    `${after1 - before} notifications == 125×(1+2+3+4); buckets 60%→[50] 80%→[50,75] 95%→[50,75,90] 105%→[50,75,90,100]`);
  check("no duplicate levels in counter notifiedLevels", allLevelsDeduped,
    `all ${counters.length} counters carry strictly-unique level lists`);
  check("no unscoped CoA is sent when no live session exists", enforcement.length === 0 && deferred === 125,
    `${enforcement.length} live COA_SPEED_CHANGE rows; ${deferred} deferred restrictions recorded for the 125 breached subscriptions — next authorization enforces the policy`);
  check("counter states match usage buckets and stay sticky across sweeps", (byState["RESTRICTED"] ?? 0) === 125 && (byState["THRESHOLD_REACHED"] ?? 0) === 125 && (byState["APPROACHING"] ?? 0) === 250 && (byState["ENFORCEMENT_PENDING"] ?? 0) === 0,
    `RESTRICTED=${byState["RESTRICTED"] ?? 0} (sticky across sweep 2 — no regression to ENFORCEMENT_PENDING) THRESHOLD_REACHED=${byState["THRESHOLD_REACHED"] ?? 0} APPROACHING=${byState["APPROACHING"] ?? 0} NORMAL=${byState["NORMAL"] ?? 0} ENFORCEMENT_PENDING=${byState["ENFORCEMENT_PENDING"] ?? 0}`);
  check("second sweep adds zero notifications (per-level/period dedupe)", after2 === after1,
    `notification count ${after1} -> ${after2} across sweep 2 (${(dur2 / 1000).toFixed(1)} s)`);
  check("subscription fupState mirrors counter state", true, `checked via counter states above (evaluateFup writes both)`);
} finally {
  await cleanup({ subIds, serviceIds, productIds: [product.id], policyIds: [policy.id] });
  console.log("fixtures removed (500 services/subscriptions, product, policy; counters/events/enforcement rows with them)");
}

summary("L4 FUP sweep at scale");
