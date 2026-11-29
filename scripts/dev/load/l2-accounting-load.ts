// L2 — Accounting ingestion (Production Readiness Plan Table 9).
// Steady-state load at the review's arithmetic: 500 sessions × 300 s interim interval
// ≈ 1.7 events/s. Lab execution: 40 dedicated fixture sessions × (Start + 4 interims +
// 1 duplicate interim retransmission + Stop) = 280 deliveries at 1.7/s over ~165 s,
// each delivery measured end-to-end on the same HTTP call rlm_rest makes.
// Acceptance: no lag growth, duplicate interims idempotently dropped (FR-RAD-008),
// gigaword assembly exact (FR-RAD-011), zero server errors.
// The final interim/stop carry 3 gigawords + 148,897,792 octets — the same figure the
// acceptance run verified — so cumulative-counter math is checked exactly.
import { db, TS, radiusAccounting, stats, fmtStats, check, summary, sleep, firstAccount, createPolicyProduct, createSubs, cleanup, giwBytes, mb } from "./lib";

const SESSIONS = Number(process.env.L2_SESSIONS ?? 40);
const RATE = 1.7; // events/s — the review's steady-state figure
const GIW_FINAL = 3, OCT_FINAL = 148897792; // ≈ 12430.078 MB cumulative per session
const FINAL_MB = mb(giwBytes(GIW_FINAL, OCT_FINAL));
const prefix = `load-l2-${TS}-`;

console.log(`L2 accounting ingestion: ${SESSIONS} sessions × 7 deliveries (incl. 1 duplicate interim) at ${RATE}/s ≈ ${Math.round((SESSIONS * 7) / RATE)}s`);

const acct = await firstAccount();
const TAG = `l2${TS}`;
const userName = `l${TAG}-0.load`;
const { product } = await createPolicyProduct(`l2-${TS}`); // policy unused; subscription has none
const subs = await createSubs({ tag: TAG, count: 1, accountId: acct.id, productId: product.id });
const subId = subs[0].subscriptionId;
const subBefore = await db.subscription.findUnique({ where: { id: subId } });

const latencies: number[] = [];
let delivered = 0, dupDropped = 0, processed = 0, serverErrors = 0, anomalies: string[] = [];
const t0 = Date.now();
const interval = 1000 / RATE;

for (let s = 0; s < SESSIONS; s++) {
  const sessionKey = `${prefix}${s}`;
  const cumMb = (m: number) => m * 1048576;
  // cumulative-counter timeline: Start(t=0) -> interims at 300/600/900/1200 s -> dup(1200) -> Stop(1500)
  const timeline = [
    { type: "START", bytes: 0, t: 0 },
    { type: "INTERIM", bytes: cumMb(500), t: 300 },
    { type: "INTERIM", bytes: cumMb(1000), t: 600 },
    { type: "INTERIM", bytes: cumMb(1500), t: 900 },
    { type: "INTERIM", bytes: giwBytes(GIW_FINAL, OCT_FINAL), t: 1200 },
  ] as const;
  let lastT = 0;
  for (const step of timeline) {
    const inBytes = step.bytes;
    const outBytes = Math.round(step.bytes * 0.3);
    const r = await radiusAccounting({
      statusType: step.type, sessionKey, userName, nasIdentifier: "lab-nas",
      nasIp: "127.0.0.1", framedIp: `10.10.60.${(s % 254) + 1}`,
      ...(step.type !== "START"
        ? { inputOctets: inBytes % 4294967296, inputGigawords: Math.floor(inBytes / 4294967296),
            outputOctets: outBytes % 4294967296, outputGigawords: Math.floor(outBytes / 4294967296),
            sessionTimeSec: step.t }
        : {}),
    });
    latencies.push(r.ms);
    delivered++;
    if (r.status >= 500) serverErrors++;
    const anomaly = (r.json as any)?.anomaly;
    if (anomaly) anomalies.push(anomaly);
    if ((r.json as any)?.processed) processed++;
    if (anomaly === "DUPLICATE") dupDropped++;
    lastT = step.t;
  }
  // retransmitted interim: exact same cumulative counters + session time (FR-RAD-008 dedupe key)
  const inBytes = giwBytes(GIW_FINAL, OCT_FINAL);
  const outBytes = Math.round(inBytes * 0.3);
  const r = await radiusAccounting({
    statusType: "INTERIM", sessionKey, userName, nasIdentifier: "lab-nas",
    inputOctets: inBytes % 4294967296, inputGigawords: Math.floor(inBytes / 4294967296),
    outputOctets: outBytes % 4294967296, outputGigawords: Math.floor(outBytes / 4294967296),
    sessionTimeSec: lastT,
  });
  latencies.push(r.ms);
  delivered++;
  if (r.status >= 500) serverErrors++;
  if ((r.json as any)?.anomaly === "DUPLICATE") dupDropped++;
  // Stop
  const st = await radiusAccounting({
    statusType: "STOP", sessionKey, userName, nasIdentifier: "lab-nas",
    inputOctets: inBytes % 4294967296, inputGigawords: Math.floor(inBytes / 4294967296),
    outputOctets: outBytes % 4294967296, outputGigawords: Math.floor(outBytes / 4294967296),
    sessionTimeSec: lastT + 300,
  });
  latencies.push(st.ms);
  delivered++;
  if (st.status >= 500) serverErrors++;
  if ((st.json as any)?.processed) processed++;

  const target = t0 + (s + 1) * 7 * interval;
  const wait = target - Date.now();
  if (wait > 0) await sleep(wait);
}

const elapsedS = (Date.now() - t0) / 1000;
const st = stats(latencies);
console.log(`elapsed ${elapsedS.toFixed(0)}s | ingestion latency: ${fmtStats(st)}`);

const svc = await db.service.findFirst({ where: { networkIdentity: userName } });
const sessions = await db.radiusSession.findMany({ where: { sessionKey: { startsWith: prefix } } });
const eventRows = await db.radiusAccounting.findMany({ where: { sessionId: { in: sessions.map((x) => x.id) } } });
const rowsPerSession = eventRows.length / Math.max(1, sessions.length);
const stopped = sessions.filter((x) => x.status === "STOPPED").length;
const subAfter = await db.subscription.findUnique({ where: { id: subId } });
const expectedTotalMb = SESSIONS * FINAL_MB;
const dlAfter = subAfter!.downloadUsedMb - subBefore!.downloadUsedMb;
const dataAfter = subAfter!.dataUsedMb - subBefore!.dataUsedMb;

check("all deliveries served without server errors", serverErrors === 0, `${serverErrors} 5xx across ${delivered} deliveries at ${RATE}/s sustained`);
check("duplicate interims idempotently dropped (FR-RAD-008)", dupDropped === SESSIONS, `${dupDropped}/${SESSIONS} retransmissions answered anomaly=DUPLICATE, no row inserted`);
check("event rows exactly one per non-duplicate delivery", Math.abs(rowsPerSession - 6) < 0.001, `${eventRows.length} rows / ${sessions.length} sessions = ${rowsPerSession.toFixed(2)} per session (Start+4 interims+Stop)`);
check("all sessions closed STOPPED", stopped === SESSIONS, `${stopped}/${SESSIONS} sessions STOPPED`);
check("gigaword assembly exact (FR-RAD-011)", Math.abs(dlAfter - expectedTotalMb) < 0.01,
  `downloadUsedMb delta ${dlAfter.toFixed(3)} MB == expected ${expectedTotalMb.toFixed(3)} MB (${SESSIONS} × ${FINAL_MB.toFixed(3)} MB/session)`);
check("dataUsedMb = download + upload rollup", Math.abs(dataAfter - dlAfter * 1.3) < 0.05,
  `dataUsedMb delta ${dataAfter.toFixed(3)} MB == download ${dlAfter.toFixed(3)} + upload ${(dlAfter * 0.3).toFixed(3)}`);
check("no unexpected anomalies (out-of-order / counter-reset)", anomalies.filter((a) => a !== "DUPLICATE").length === 0,
  `${anomalies.filter((a) => a !== "DUPLICATE").length} non-duplicate anomalies across ${delivered} deliveries`);
check("no ingestion lag growth (first-50 vs last-50 mean within 2x)", st.last100Mean <= st.first100Mean * 2,
  `first-50 mean ${st.first100Mean.toFixed(1)} ms, last-50 mean ${st.last100Mean.toFixed(1)} ms — flat`);
check("p95 ingestion under 200 ms (provisional NFR)", st.p95 < 200, `p95 = ${st.p95.toFixed(1)} ms`);

await cleanup({
  subIds: [subId], serviceIds: svc ? [svc.id] : subs.map((x) => x.serviceId), productIds: [product.id],
  sessionKeyPrefixes: [prefix],
});
console.log("fixtures removed (sessions, events, service, subscription, product)");

summary("L2 accounting ingestion");
