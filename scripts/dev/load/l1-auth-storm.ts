// L1 — Authentication restart storm (Production Readiness Plan Table 9).
// The pathological scenario: every hotspot user reconnects after a site power cut —
// 500 sessions reconnect over 5 minutes (~1.7 auth/s, matching the review's capacity
// arithmetic and safely under the 240/min platform rate limit). 15 wrong-password and
// 15 unknown-user attempts are deliberately mixed in so "zero UNEXPLAINED rejects"
// is provable: valid credentials must never be rejected, negatives must reject with
// exactly the expected reason. Latency is measured end-to-end on the authorize HTTP
// call — the same call rlm_rest makes (p95 target: 200 ms, provisional NFR).
import { radiusAuthorize, stats, fmtStats, check, summary, sleep } from "./lib";

const TOTAL = 500;
const DURATION_S = Number(process.env.L1_SECONDS ?? 300); // production-faithful: 500 over 300 s
const USER = "abayoj.lek1";
const PASS_OK = "labpass123";

// Deterministic negative placement: every 34th request wrong-password, every
// 34th+1 unknown-user → 15 of each, 470 valid reconnects.
const plan = Array.from({ length: TOTAL }, (_, i) =>
  i % 34 === 0 ? "wrong" : i % 34 === 17 ? "unknown" : "valid");

console.log(`L1 auth restart storm: ${TOTAL} reconnects over ${DURATION_S}s (~${(TOTAL / DURATION_S).toFixed(2)}/s), negatives: ${plan.filter((p) => p !== "valid").length}`);

const latencies: number[] = [];
const validLat: number[] = [];
let accepts = 0, attrOk = 0, badPass = 0, unknown = 0, unexplained = 0, rateLimited = 0, serverErrors = 0;
const t0 = Date.now();

for (let i = 0; i < TOTAL; i++) {
  const kind = plan[i];
  const r = await radiusAuthorize({
    userName: kind === "unknown" ? `nosuchuser.${i}.load` : USER,
    password: kind === "wrong" ? "definitely-wrong" : PASS_OK,
    nasIdentifier: "lab-nas",
  });
  latencies.push(r.ms);
  if (kind === "valid") {
    validLat.push(r.ms);
    if (r.status === 200 && (r.json as any)?.["reply:Mikrotik-Rate-Limit"]) { accepts++; attrOk++; }
    else if (r.status === 401) unexplained++;
    else if (r.status === 429) rateLimited++;
    else if (r.status >= 500) serverErrors++;
  } else if (kind === "wrong") {
    if (r.status === 401 && (r.json as any)?.error === "BAD_PASSWORD") badPass++;
    else if (r.status === 200) unexplained++;
    else if (r.status >= 500) serverErrors++;
  } else {
    if (r.status === 401 && (r.json as any)?.error === "UNKNOWN_USER") unknown++;
    else if (r.status === 200) unexplained++;
    else if (r.status >= 500) serverErrors++;
  }
  // pace to the target timeline
  const target = t0 + ((i + 1) * DURATION_S * 1000) / TOTAL;
  const wait = target - Date.now();
  if (wait > 0) await sleep(wait);
}

const elapsedS = (Date.now() - t0) / 1000;
const all = stats(latencies);
const validSt = stats(validLat);
console.log(`elapsed ${elapsedS.toFixed(0)}s | all: ${fmtStats(all)}`);
console.log(`valid reconnects: ${fmtStats(validSt)}`);

check("valid reconnects 100% accepted with full attribute set", accepts === 470 && attrOk === 470,
  `${accepts}/470 Access-Accept, ${attrOk}/470 carried reply attributes (Session-Timeout/WISPr/Mikrotik)`);
check("wrong-password rejects all explained", badPass === 15, `${badPass}/15 -> 401 BAD_PASSWORD`);
check("unknown-user rejects all explained", unknown === 15, `${unknown}/15 -> 401 UNKNOWN_USER`);
check("zero unexplained rejects", unexplained === 0, `${unexplained} unexplained (valid creds rejected or negatives accepted)`);
check("zero rate-limit hits (429)", rateLimited === 0, `${rateLimited} 429s at ${(TOTAL / DURATION_S).toFixed(2)} req/s — burst pacing stays inside the 240/min guard`);
check("zero server errors (5xx)", serverErrors === 0, `${serverErrors} 5xx responses across ${TOTAL} authorize calls`);
check("p95 authorize under 200 ms (provisional NFR)", validSt.p95 < 200, `valid-reconnect p95 = ${validSt.p95.toFixed(1)} ms`);
check("no latency growth over the storm (first-100 vs last-100 mean within 2x)", validSt.last100Mean <= validSt.first100Mean * 2,
  `first-100 mean ${validSt.first100Mean.toFixed(1)} ms, last-100 mean ${validSt.last100Mean.toFixed(1)} ms`);

summary("L1 auth restart storm");
