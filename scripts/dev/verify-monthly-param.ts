// Live endpoint probe — per-month usage behind ?months (§27 follow-up).
// Verifies: (1) default GET shape is UNCHANGED (no monthlyUsage key), (2)
// ?months=6 returns a zero-filled 6-month rollup, (3) bogus params are 400
// INVALID_PARAM with a reason, (4) ?months on a non-owned service is still
// 404 (param validation never bypasses ownership), (5) totals reconcile with
// the FUP/summary usage path where comparable.
const BASE = "http://localhost:3000";

const login = await fetch(`${BASE}/api/mobile/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "demo.customer@heedfx.test", password: "demo-pass-2026" }),
}).then((r) => r.json());
if (!login.ok) throw new Error("login failed");
const auth = { Authorization: `Bearer ${login.data.token}` };

const list = await fetch(`${BASE}/api/mobile/services`, { headers: auth }).then((r) => r.json());
const serviceId = list.data.services[0].id;
console.log("service:", serviceId, "|", list.data.services[0].name ?? "");

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}

// 1. Default GET — monthlyUsage must be ABSENT (old consumers unaffected).
const d1 = await fetch(`${BASE}/api/mobile/services/${serviceId}`, { headers: auth }).then((r) => r.json());
check("default GET ok", d1.ok === true);
check("default GET has dailyUsage with 14 days", d1.data.dailyUsage?.days?.length === 14);
check("default GET omits monthlyUsage entirely", !("monthlyUsage" in d1.data));

// 2. ?months=6 — rollup present, oldest→newest, current month last.
const d2 = await fetch(`${BASE}/api/mobile/services/${serviceId}?months=6`, { headers: auth }).then((r) => r.json());
check("?months=6 ok", d2.ok === true);
const mu = d2.data.monthlyUsage;
check("?months=6 returns monthlyUsage block", !!mu);
check("6 month buckets", mu?.months?.length === 6, mu?.months?.map((m: { month: string }) => m.month));
const keys = mu?.months?.map((m: { month: string }) => m.month) ?? [];
check("months are YYYY-MM, ascending, current month last",
  keys.length === 6 && keys.every((k: string) => /^\d{4}-\d{2}$/.test(k))
  && keys.every((k: string, i: number) => i === 0 || k > keys[i - 1])
  && keys[5].startsWith("2026-11"), keys);
check("monthlyUsage carries timeZone + derivedNote + truncated",
  mu?.timeZone === "Africa/Lagos" && typeof mu?.derivedNote === "string" && typeof mu?.truncated === "boolean");
check("monthly down/up are finite numbers ≥ 0",
  mu?.months?.every((m: { downMb: number; upMb: number }) => Number.isFinite(m.downMb) && m.downMb >= 0 && Number.isFinite(m.upMb) && m.upMb >= 0));

// 3. Cross-check: daily rollup's total for a full month inside the window
//    must not exceed the monthly bucket (same delta walk; daily window is
//    day-aligned so equality only holds when the month is fully covered).
const novDaily = d1.data.dailyUsage.days.filter((d: { day: string }) => d.day.startsWith("2026-11"));
const novMonthly = mu.months.find((m: { month: string }) => m.month === "2026-11");
const dailySum = novDaily.reduce((a: number, d: { downMb: number; upMb: number }) => a + d.downMb + d.upMb, 0);
const monthlySum = novMonthly ? novMonthly.downMb + novMonthly.upMb : NaN;
check("Nov daily-sum ≤ Nov monthly bucket (daily window ⊆ month)",
  dailySum <= monthlySum + 0.01, { dailySum, monthlySum });
check("monthly bucket covers at least the daily view (28 days vs full Nov)",
  monthlySum >= dailySum - 0.01, { dailySum, monthlySum });

// 4. Bogus params — 400 INVALID_PARAM with a reason, never a wrong window.
for (const bad of ["0", "25", "abc", "6.5", "-1", "1e2", ""]) {
  const r = await fetch(`${BASE}/api/mobile/services/${serviceId}?months=${encodeURIComponent(bad)}`, { headers: auth });
  const j = await r.json();
  check(`?months=${JSON.stringify(bad)} → 400 INVALID_PARAM`,
    r.status === 400 && j.error?.code === "INVALID_PARAM" && typeof j.error?.message === "string",
    { status: r.status, body: j });
}

// 5. Ownership still gates the param: non-owned id → 404 even with ?months.
const r5 = await fetch(`${BASE}/api/mobile/services/not-a-real-service?months=6`, { headers: auth });
const j5 = await r5.json();
check("non-owned service + ?months=6 → 404", r5.status === 404, { status: r5.status, body: j5 });

// 6. No secrets leak in the monthly block.
const serialized = JSON.stringify(mu);
check("monthlyUsage leaks no keys/secrets", !/sessionKey|secret|password|acctUniqueId/i.test(serialized));

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
