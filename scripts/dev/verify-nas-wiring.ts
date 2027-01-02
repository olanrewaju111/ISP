// §23 bench acceptance — wire a physical MikroTik NAS (RouterOS sim) to the
// platform and prove every leg of the §21 pattern live:
//   RouterOS login.html CHAP challenge → voucher redemption → one-use CHAP
//   hand-back → NAS POST /login → RADIUS CHAP Access-Request (real UDP →
//   FreeRADIUS → rlm_rest) → Access-Accept with the
//   full attribute set → accounting Start/Interim → RADIUS CoA speed change
//   (validated ACK) → CoA NAK on an unknown session (BR-037) → CoA disconnect
//   (+ acct Stop) → RouterOS REST enforcement (MIKROTIK_API) → RECONNECT.
//
// Usage: bun scripts/dev/verify-nas-wiring.ts [NAS_CODE]   (default NAS-BENCH-01)
import { PrismaClient } from "../../src/lib/prisma-client";
import { randomBytes } from "node:crypto";
import { decryptNasSecret, encryptNasSecret } from "@/lib/nas-credentials";
import { dispatchEnforcement } from "@/lib/gateway";
import { processAccountingEvent } from "@/lib/network";
import { ingestAccounting } from "@/lib/aaa/radius";
import { buildSocialRuleset } from "@/lib/social-bundles";

if (process.env.NODE_ENV === "production") {
  throw new Error("NAS wiring integration verification is destructive lab tooling and must never run in production");
}

// This integration harness is the only caller that may target its own local
// simulator. Production code never receives this opt-in from the app config.
process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS = "1";

const db = new PrismaClient();
const BASE = "http://localhost:3000"; // match the canonical app origin used by the other cookie-authenticated integration journeys
const NAS_CODE = process.argv[2] ?? "NAS-BENCH-01";
const CLIENT_MAC = "AA:BB:CC:DD:EE:F0";
const CLIENT_IP = "10.5.50.41";
const HTTP_PORT = 8080;
const REST_PORT = 8081;
const COA_PORT = 3799;
const NAS_RADIUS_SECRET = process.env.NAS_RADIUS_SECRET?.trim();
const COA_SECRET = NAS_RADIUS_SECRET ?? "";
const API_SECRET = randomBytes(32).toString("hex");
if (!/^[0-9a-fA-F]{64}$/.test(process.env.HFX_NAS_CREDENTIAL_KEY ?? "")) {
  throw new Error("HFX_NAS_CREDENTIAL_KEY must be supplied by the lab/CI environment");
}
if (!NAS_RADIUS_SECRET || NAS_RADIUS_SECRET.length < 32) {
  throw new Error("NAS_RADIUS_SECRET must be supplied by the lab/CI environment; no committed test default is allowed");
}
const XFF = "203.0.113.77"; // fresh bucket — portal rate limits are per-IP

let failed = 0;
const t0 = Date.now();
function stamp(): string { return `[+${String(Math.round((Date.now() - t0) / 1000)).padStart(3, "s")}s]`; }
function check(label: string, cond: unknown, detail?: unknown): boolean {
  const ok = Boolean(cond);
  if (!ok) failed++;
  console.log(`${stamp()} ${ok ? "PASS" : "FAIL"}  ${label}${detail !== undefined && !ok ? ` — ${JSON.stringify(detail)}` : ""}`);
  return ok;
}

type CoaLogCapture = { events: Record<string, unknown>[]; restore: () => void };
function captureCoaLogEvents(): CoaLogCapture {
  const events: Record<string, unknown>[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const collect = (args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== "string" || !arg.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(arg) as Record<string, unknown>;
        if (parsed.category === "radius" && typeof parsed.event === "string" && parsed.event.startsWith("radius.coa.")) {
          events.push(parsed);
        }
      } catch { /* ordinary console output is not a structured event */ }
    }
  };
  console.log = (...args: Parameters<typeof console.log>) => { collect(args); original.log(...args); };
  console.warn = (...args: Parameters<typeof console.warn>) => { collect(args); original.warn(...args); };
  console.error = (...args: Parameters<typeof console.error>) => { collect(args); original.error(...args); };
  return {
    events,
    restore: () => { console.log = original.log; console.warn = original.warn; console.error = original.error; },
  };
}

async function api(path: string, init?: RequestInit) {
  // Cookie-authenticated mutations must carry the same-origin proof enforced by
  // the production API. Keep the harness honest instead of bypassing that guard.
  const headers = new Headers(init?.headers);
  headers.set("Origin", BASE);
  const res = await fetch(`${BASE}${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, res };
}

async function issueChapContext(mac = CLIENT_MAC): Promise<{ chapIdHex: string; chapChallengeHex: string }> {
  const response = await fetch(`http://127.0.0.1:${HTTP_PORT}/?mac=${encodeURIComponent(mac)}`, {
    redirect: "manual", signal: AbortSignal.timeout(10_000),
  });
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) throw new Error("NAS simulator did not redirect with a RouterOS CHAP challenge");
  const portal = new URL(location);
  const chapIdHex = portal.searchParams.get("chapIdHex") ?? "";
  const chapChallengeHex = portal.searchParams.get("chapChallengeHex") ?? "";
  if (!/^[0-9a-f]{2}$/i.test(chapIdHex) || !/^[0-9a-f]{32}$/i.test(chapChallengeHex)) {
    throw new Error("NAS simulator returned an invalid CHAP challenge");
  }
  return { chapIdHex, chapChallengeHex };
}

async function requestChapHandback(
  code: string,
  challenge: { chapIdHex: string; chapChallengeHex: string },
  voucherMac = CLIENT_MAC,
) {
  return api("/api/hotspot/mikrotik/handback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": XFF },
    body: JSON.stringify({
      code, mac: voucherMac, ip: CLIENT_IP, nas: NAS_CODE,
      dst: "http://example.com/after-login",
      chapIdHex: challenge.chapIdHex,
      chapChallengeHex: challenge.chapChallengeHex,
    }),
  });
}

async function submitChapHandback(handback: Record<string, string>, macOverride?: string) {
  const action = new URL(handback.actionUrl);
  if (macOverride) action.searchParams.set("mac", macOverride);
  const form = new URLSearchParams({
    username: handback.username,
    password: handback.password,
    dst: handback.dst,
    popup: handback.popup,
    login: "Connect",
  });
  const response = await fetch(action.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function authenticateViaChap(code: string, mac = CLIENT_MAC, voucherMac = mac) {
  const challenge = await issueChapContext(mac);
  const handback = await requestChapHandback(code, challenge, voucherMac);
  const data = handback.body?.data as Record<string, string> | undefined;
  if (handback.status !== 200 || !data?.actionUrl) {
    return { status: handback.status, body: handback.body, handbackStatus: handback.status };
  }
  const login = await submitChapHandback(data, mac === voucherMac ? undefined : mac);
  return { status: login.status, body: login.body, handbackStatus: handback.status };
}

// ---------------------------------------------------------------- preflight
const pre = await api("/api/payments/config");
if (pre.status === 0 || pre.status >= 500) {
  console.log("app not reachable — run: bash scripts/dev/boot-portal-lab.sh");
  process.exit(1);
}

// ---------------------------------------------------------------- 1. bench row
const bench = await db.nASDevice.upsert({
  where: { code: NAS_CODE },
  create: {
    code: NAS_CODE,
    name: "Bench MikroTik (RouterOS sim)",
    vendor: "MIKROTIK",
    model: "hAP ax² (sim)",
    softwareVersion: "7.14 (sim)",
    ipAddress: "127.0.0.1",
    hotspotAddress: `127.0.0.1:${HTTP_PORT}`,
    site: "LAB",
    status: "ONLINE",
    capabilitiesJson: JSON.stringify({ coa: true, disconnect: true, api: true, strictQuota: false, benchSim: true }),
    interimIntervalSec: 300,
    coaPort: COA_PORT,
    coaSecret: encryptNasSecret(COA_SECRET, `${NAS_CODE}:coa`),
    apiBaseUri: `http://127.0.0.1:${REST_PORT}`,
    apiUsername: "hfx-api",
    apiSecret: encryptNasSecret(API_SECRET, `${NAS_CODE}:api`),
    lastSeenAt: new Date(),
  },
  update: {
    ipAddress: "127.0.0.1", hotspotAddress: `127.0.0.1:${HTTP_PORT}`,
    coaPort: COA_PORT, coaSecret: encryptNasSecret(COA_SECRET, `${NAS_CODE}:coa`),
    apiBaseUri: `http://127.0.0.1:${REST_PORT}`, apiUsername: "hfx-api", apiSecret: encryptNasSecret(API_SECRET, `${NAS_CODE}:api`),
    status: "ONLINE", lastSeenAt: new Date(),
  },
});
console.log(`== bench NAS row ${bench.code} (id ${bench.id})`);

// ---------------------------------------------------------------- 2. start the sim
// stdout/stderr are piped and pumped to files (line-buffered sim output, always
// on disk for forensics — a crashed NAS must still explain itself).
const simOut = Bun.file("/tmp/nas-sim-stdout.log").writer();
const simErr = Bun.file("/tmp/nas-sim-stderr.log").writer();
const sim = Bun.spawn(["python3", "-u", "scripts/dev/mikrotik-nas-sim.py",
  "--nas-code", NAS_CODE,
  "--http-port", String(HTTP_PORT), "--rest-port", String(REST_PORT), "--coa-port", String(COA_PORT),
  "--client-mac", CLIENT_MAC, "--client-ip", CLIENT_IP,
  "--interim-sec", "3",
  "--portal", BASE,
], { stdout: "pipe", stderr: "pipe", env: { ...process.env, NAS_RADIUS_SECRET, NAS_COA_SECRET: COA_SECRET, NAS_API_SECRET: API_SECRET } });
const cleanup = () => { try { sim.kill(); } catch { /* gone */ } };

function pump(stream: ReadableStream<Uint8Array>, sink: { write: (b: Uint8Array) => number; flush?: () => void; end?: () => void }): void {
  void (async () => {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sink.write(value);
        sink.flush?.();
      }
    } catch { /* stream closed */ } finally { sink.end?.(); }
  })();
}
pump(sim.stdout as ReadableStream<Uint8Array>, simOut);
pump(sim.stderr as ReadableStream<Uint8Array>, simErr);

function flushSimLogs(): void {
  try { simOut.flush?.(); simErr.flush?.(); } catch { /* sinks may be closed */ }
}

async function simStatus(): Promise<Record<string, any>> {
  const res = await fetch(`http://127.0.0.1:${HTTP_PORT}/status`, { signal: AbortSignal.timeout(5_000) });
  return res.json();
}
let up = false;
let occupant: string | null = null;
for (let i = 0; i < 30 && !up; i++) {
  try {
    const st = await simStatus();
    // guard against a stale bench box holding the ports — accepting a foreign
    // NAS's answers would validate the wrong device silently
    if (st.nas_code !== NAS_CODE) { occupant = String(st.nas_code); break; }
    up = true;
  } catch { await new Promise(r => setTimeout(r, 300)); }
}
if (occupant) {
  console.log(`FAIL  port ${HTTP_PORT} is held by another NAS sim "${occupant}" — pkill -f mikrotik-nas-sim and retry`);
  cleanup();
  process.exit(1);
}
if (!up) {
  flushSimLogs();
  console.log("FAIL  NAS sim did not start — /tmp/nas-sim-stderr.log:");
  console.log(await Bun.file("/tmp/nas-sim-stderr.log").text());
  cleanup();
  process.exit(1);
}
console.log(`${stamp()} == NAS sim up (hotspot :8080, RouterOS REST :8081, CoA :3799)`);

const decryptedApiSecret = decryptNasSecret(bench.apiSecret, `${NAS_CODE}:api`);
const directApiProbe = await fetch(`http://127.0.0.1:${REST_PORT}/rest/system/resource`, {
  headers: { Authorization: `Basic ${Buffer.from(`hfx-api:${decryptedApiSecret ?? ""}`).toString("base64")}` },
  signal: AbortSignal.timeout(5000),
});
check("encrypted NAS API credential decrypts and authenticates against the bench RouterOS REST endpoint",
  directApiProbe.status === 200, { status: directApiProbe.status });
process.on("exit", cleanup);
process.on("SIGTERM", () => { cleanup(); process.exit(143); });
process.on("SIGINT", () => { cleanup(); process.exit(130); });

try {
  // -------------------------------------------------------- 3. physical landing leg
  const landing = await fetch(`http://127.0.0.1:${HTTP_PORT}/`, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
  const loc = landing.headers.get("location") ?? "";
  check("hotspot landing redirects the walk-in client to the portal with NAS identity (§21 stock-login.html pattern)",
    landing.status === 302 && loc.includes(`/hotspot?nas=${NAS_CODE}`) && loc.includes(`mac=AA-BB-CC-DD-EE-F0`) && loc.includes(`ip=${CLIENT_IP}`),
    { status: landing.status, loc });

  // -------------------------------------------------------- 4. sell fresh codes (agent rail)
  const login = await api("/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "agent.freedomnet@heedfx.ng", password: process.env.HFX_DEMO_SEED_PASSWORD ?? "demo123" }),
  });
  if (login.status !== 200 || !login.body?.ok) {
    throw new Error(`agent login failed: HTTP ${login.status} ${login.body?.error?.code ?? "UNKNOWN"}`);
  }
  const token = /hfx_session=([^;]+)/.exec(login.res.headers.get("set-cookie") ?? "")?.[1];
  if (!token) throw new Error("agent login succeeded without issuing the staff session cookie");
  const me = await api("/api/auth/me", { headers: { Cookie: `hfx_session=${token}` } });
  const identity = me.body?.data?.user;
  if (me.status !== 200 || identity?.role !== "AGENT" || !identity?.agentId) {
    throw new Error(`agent session identity invalid: HTTP ${me.status} role=${identity?.role ?? "missing"} code=${me.body?.error?.code ?? "none"}`);
  }
  const agentId = String(identity.agentId);
  const opts = await api("/api/vouchers/purchase-options", { headers: { Cookie: `hfx_session=${token}` } });
  const products = opts.body?.data?.products;
  if (opts.status !== 200 || !Array.isArray(products)) {
    throw new Error(`agent purchase options failed: HTTP ${opts.status} code=${opts.body?.error?.code ?? "none"}`);
  }
  const dayPass = products.find((p: { id: string; code: string }) => p.code === "PRD-DAY-PASS");
  if (!dayPass?.id) throw new Error("agent purchase options omitted PRD-DAY-PASS");
  const sale = await api("/api/vouchers", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: `hfx_session=${token}` },
    body: JSON.stringify({ action: "AGENT_SELL", agentId, productId: dayPass.id, quantity: 2 }),
  });
  const items = sale.body?.data?.items;
  if (sale.status !== 201 || !Array.isArray(items)) {
    throw new Error(`agent Day Pass sale failed: HTTP ${sale.status} code=${sale.body?.error?.code ?? "none"} message=${sale.body?.error?.message ?? "no response payload"}`);
  }
  const codes = (items as { code: string }[]).map(i => i.code);
  check("fresh Day Pass codes sold on the agent rail (BR-012 redeem discipline)", codes.length === 2, sale.body);
  const code = codes[0];

  // -------------------------------------------------------- 5. portal connect → challenge-bound CHAP hand-back
  const initialChallenge = await issueChapContext();
  const lastSeenBeforeRadius = new Date(Date.now() - 60_000);
  await db.nASDevice.update({ where: { id: bench.id }, data: { lastSeenAt: lastSeenBeforeRadius } });
  const connect = await api("/api/hotspot/connect", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": XFF },
    body: JSON.stringify({ code, mac: CLIENT_MAC, ip: CLIENT_IP, nas: NAS_CODE, dst: "http://example.com/after-login", chapIdHex: initialChallenge.chapIdHex, chapChallengeHex: initialChallenge.chapChallengeHex }),
  });
  const red = connect.body.data?.redirect ?? {};
  check("portal connect REDEEMs and returns the registered MikroTik login endpoint without credentials in its URL",
    connect.body.data?.outcome === "REDEEM" && red.adapter === "MIKROTIK"
      && red.url?.startsWith(`http://127.0.0.1:${HTTP_PORT}/login?`)
      && !red.url?.includes("username=") && !red.url?.includes("password=") && red.url?.includes("popup=true"),
    connect.body);
  const legacyGet = await fetch(`http://127.0.0.1:${HTTP_PORT}/login?username=${encodeURIComponent(code)}&password=${encodeURIComponent(code)}`, {
    headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000),
  });
  check("NAS simulator rejects legacy GET login with credentials in the URL", legacyGet.status === 405, legacyGet.status);
  const subRef = connect.body.data?.subscriptionReference as string | null;

  // -------------------------------------------------------- 6. the browser computes CHAP and the NAS sends CHAP-Password to RADIUS
  const handback = await requestChapHandback(code, initialChallenge);
  const handbackData = handback.body?.data as Record<string, string> | undefined;
  check("server hand-back validates the voucher and returns a one-challenge CHAP response (not cleartext credentials)",
    handback.status === 200 && Boolean(handbackData?.actionUrl)
      && handbackData?.username === code && /^[0-9a-f]{32}$/i.test(handbackData?.password ?? ""),
    { status: handback.status, actionUrl: handbackData?.actionUrl, username: handbackData?.username });
  const chapLogin = handbackData ? await submitChapHandback(handbackData) : { status: 0, body: {} };
  const hb = chapLogin.body as Record<string, any>;
  check("hand-back POST /login → CHAP Access-Request → Access-Accept (authenticator verified end-to-end)",
    handback.status === 200 && chapLogin.status === 200 && hb.authenticated === true
      && handback.res.headers.get("cache-control")?.includes("no-store"),
    { handbackStatus: handback.status, status: chapLogin.status, body: hb });
  const authAudit = await db.auditLog.findFirst({ where: { action: "RADIUS_AUTH_ACCEPT" }, orderBy: { createdAt: "desc" } });
  const nasAfterAuth = await db.nASDevice.findUnique({ where: { id: bench.id } });
  check("RADIUS Access-Accept is durably correlated and verified NAS contact advances lastSeenAt",
    Boolean(authAudit?.correlationId) && Boolean(nasAfterAuth?.lastSeenAt && nasAfterAuth.lastSeenAt > lastSeenBeforeRadius),
    { correlationId: authAudit?.correlationId, lastSeenAt: nasAfterAuth?.lastSeenAt });
  if (chapLogin.status !== 200) {
    const rejects = await db.auditLog.findMany({
      where: { action: "RADIUS_AUTH_REJECT" },
      orderBy: { createdAt: "desc" },
      take: 8,
      select: { after: true, entityId: true, createdAt: true },
    });
    console.log("RADIUS_AUTH_REJECT_DIAGNOSTICS " + JSON.stringify(rejects));
  }
  const replay = handbackData ? await submitChapHandback(handbackData) : { status: 0, body: {} };
  check("RouterOS CHAP challenge is one-use and cannot be replayed", replay.status === 400, replay.status);
  check("Access-Accept carries the §10.3/§21 attribute set (Session-Timeout, Mikrotik-Rate-Limit, WISPr, welcome)",
    hb.attributes?.["Session-Timeout"] > 0 && hb.attributes?.["Mikrotik-Rate-Limit"] === "4096k/10240k"
      && hb.attributes?.["WISPr-Bandwidth-Max-Down"] === 10240000 && hb.attributes?.["Reply-Message"] === "Welcome to myWorldConnect",
    hb.attributes);
  const sid = hb.session_id as string;

  // -------------------------------------------------------- 7. accounting start/interim land in the DB
  let session: { id: string; sessionKey: string; subscriptionId: string | null; status: string; nasDeviceId: string; inputOctetsMb: number; outputOctetsMb: number } | null = null;
  for (let i = 0; i < 20; i++) {
    session = await db.radiusSession.findFirst({ where: { username: code, nasDeviceId: bench.id }, orderBy: { startedAt: "desc" } });
    if (session && session.status === "ACTIVE" && session.inputOctetsMb > 0) break;
    await new Promise(r => setTimeout(r, 500));
  }
  check("RadiusSession ACTIVE on the bench NAS (acct Start) with Interim counters flowing (lab-accelerated 3 s)",
    Boolean(session && session.status === "ACTIVE" && session.inputOctetsMb > 0), session);
  const accountingEvidence = session
    ? await db.radiusAccounting.findFirst({ where: { sessionId: session.id }, orderBy: { createdAt: "desc" } })
    : null;
  const accountingAudit = accountingEvidence?.correlationId
    ? await db.auditLog.findFirst({ where: { correlationId: accountingEvidence.correlationId, action: "RADIUS_ACCOUNTING_EVENT" } })
    : null;
  check("RADIUS accounting row and audit event share one correlation ID",
    Boolean(accountingEvidence?.correlationId) && Boolean(accountingAudit?.id),
    { correlationId: accountingEvidence?.correlationId, accountingEvent: accountingEvidence?.eventType, auditId: accountingAudit?.id });

  // Forged NAS-IP-Address is metadata only. The packet-source value is
  // supplied by FreeRADIUS and must match the registered NAS row exactly.
  const beforeSpoof = session ? await db.radiusSession.findUnique({ where: { id: session.id } }) : null;
  const spoofAccounting = await api("/api/aaa/radius/accounting", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-RADIUS-SECRET": process.env.RADIUS_REST_SECRET ?? "" },
    body: JSON.stringify({
      statusType: "INTERIM", sessionKey: session?.sessionKey, userName: code,
      nasIdentifier: NAS_CODE, nasIp: "127.0.0.1", radiusSourceIp: "203.0.113.77",
      inputOctets: 4294967295, outputOctets: 4294967295,
    }),
  });
  const afterSpoof = session ? await db.radiusSession.findUnique({ where: { id: session.id } }) : null;
  check("forged NAS-IP-Address cannot override mismatched FreeRADIUS packet source",
    spoofAccounting.status === 200 && spoofAccounting.body.anomaly === "UNKNOWN_NAS" &&
      beforeSpoof?.inputOctetsMb === afterSpoof?.inputOctetsMb &&
      beforeSpoof?.outputOctetsMb === afterSpoof?.outputOctetsMb,
    { status: spoofAccounting.status, body: spoofAccounting.body, before: beforeSpoof, after: afterSpoof });

  // Run usage edge cases against an isolated synthetic session. Do not mutate
  // the real simulator session counters: its later Accounting-Stop must report
  // the same cumulative values the NAS actually sent.
  if (!session?.subscriptionId) throw new Error("bench RADIUS session did not resolve a subscription");
  const liveSession = await db.radiusSession.findUnique({ where: { id: session.id } });
  if (!liveSession) throw new Error("bench RADIUS session disappeared before accounting regression tests");
  const subscriptionBefore = await db.subscription.findUnique({ where: { id: session.subscriptionId } });
  if (!subscriptionBefore) throw new Error("bench subscription missing before accounting regression tests");
  const entitlementSnapshots = await db.promotionalEntitlement.findMany({
    where: { subscriptionId: subscriptionBefore.id },
  });
  await db.subscription.update({ where: { id: subscriptionBefore.id }, data: { fupPolicyId: null } });
  // A terminal Stop can be the first event retained after a NAS/FreeRADIUS
  // restart. Its final cumulative octets must still be charged exactly once.
  const stopOnlyKey = "TEST-STOP-WITHOUT-START-" + randomBytes(16).toString("hex");
  const stopOnlyBefore = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
  let stopOnlySessionId: string | null = null;
  try {
    const stopOnlyResult = await ingestAccounting({
      statusType: "STOP",
      sessionKey: stopOnlyKey,
      acctSessionId: "acct-stop-only-" + randomBytes(8).toString("hex"),
      userName: code,
      nasIdentifier: NAS_CODE,
      radiusSourceIp: "127.0.0.1",
      inputOctets: 1_048_576,
      outputOctets: 2_097_152,
      sessionTimeSec: 17,
      callingStationId: CLIENT_MAC,
    });
    const stopOnlySession = await db.radiusSession.findUnique({ where: { sessionKey: stopOnlyKey } });
    stopOnlySessionId = stopOnlySession?.id ?? null;
    const stopOnlyAfter = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("Accounting-Stop without retained Start records final counters and closes session",
      stopOnlyResult.processed === true && stopOnlySession?.status === "STOPPED" &&
        stopOnlySession.inputOctetsMb === 1 && stopOnlySession.outputOctetsMb === 2 &&
        Boolean(stopOnlyBefore && stopOnlyAfter &&
          Math.abs(stopOnlyAfter.dataUsedMb - stopOnlyBefore.dataUsedMb - 3) < 0.001),
      { result: stopOnlyResult, session: stopOnlySession,
        usageBefore: stopOnlyBefore?.dataUsedMb, usageAfter: stopOnlyAfter?.dataUsedMb });
  } finally {
    // Resolve by the deterministic synthetic key too: if the ingest call throws
    // after creating the session, the local ID assignment above may not run.
    const stopOnlySession = stopOnlySessionId
      ? await db.radiusSession.findUnique({ where: { id: stopOnlySessionId } })
      : await db.radiusSession.findUnique({ where: { sessionKey: stopOnlyKey } });
    if (stopOnlySession) {
      await db.radiusAccounting.deleteMany({ where: { sessionId: stopOnlySession.id } });
      await db.radiusSession.delete({ where: { id: stopOnlySession.id } });
    }
    if (stopOnlyBefore) {
      await db.subscription.update({
        where: { id: subscriptionBefore.id },
        data: {
          dataUsedMb: stopOnlyBefore.dataUsedMb,
          downloadUsedMb: stopOnlyBefore.downloadUsedMb,
          uploadUsedMb: stopOnlyBefore.uploadUsedMb,
          promoDataUsedMb: stopOnlyBefore.promoDataUsedMb,
          promoDownloadUsedMb: stopOnlyBefore.promoDownloadUsedMb,
          promoUploadUsedMb: stopOnlyBefore.promoUploadUsedMb,
          rolloverUsedMb: stopOnlyBefore.rolloverUsedMb,
          fupPolicyId: subscriptionBefore.fupPolicyId,
          fupState: subscriptionBefore.fupState,
        },
      });
      for (const entitlement of entitlementSnapshots) {
        await db.promotionalEntitlement.update({
          where: { id: entitlement.id },
          data: { dataMbUsed: entitlement.dataMbUsed },
        });
      }
    }
  }
  // The stop-only subtest restores the original policy; disable it again for
  // the isolated delta tests, then restore it in the outer finally below.
  await db.subscription.update({ where: { id: subscriptionBefore.id }, data: { fupPolicyId: null } });
  let accountingFixture: Awaited<ReturnType<typeof db.radiusSession.create>>;
  try {
    accountingFixture = await db.radiusSession.create({
    data: {
      sessionKey: "TEST-ACCOUNTING-" + randomBytes(16).toString("hex"),
      acctSessionId: "acct-test-" + randomBytes(8).toString("hex"),
      subscriptionId: subscriptionBefore.id,
      serviceId: liveSession.serviceId,
      username: code,
      nasDeviceId: bench.id,
      framedIp: liveSession.framedIp,
      callingStationId: "02:00:00:00:00:01",
      status: "ACTIVE",
      startedAt: new Date(Date.now() - 100000),
      lastUpdateAt: new Date(),
      sessionTimeSec: 100,
      inputOctetsMb: 10,
      outputOctetsMb: 20,
    },
    });
  } catch (error) {
    await db.subscription.update({
      where: { id: subscriptionBefore.id },
      data: { fupPolicyId: subscriptionBefore.fupPolicyId, fupState: subscriptionBefore.fupState },
    });
    throw error;
  }
  try {
    // Upload-only Interim: no download delta, but subscriber upload + total
    // usage must be charged in the same transaction as the session snapshot.
    const uploadSubBefore = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const uploadOnlyResult = await processAccountingEvent({
      sessionKey: accountingFixture.sessionKey,
      eventType: "INTERIM",
      inputOctetsMb: 11,
      outputOctetsMb: 20,
      sessionTimeSec: 101,
      reportedAt: new Date(),
    });
    const uploadSubAfter = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("upload-only Interim atomically advances session and subscriber usage",
      Boolean(uploadOnlyResult.processed && uploadSubBefore && uploadSubAfter &&
        Math.abs(uploadSubAfter.uploadUsedMb - uploadSubBefore.uploadUsedMb - 1) < 0.001 &&
        Math.abs(uploadSubAfter.dataUsedMb - uploadSubBefore.dataUsedMb - 1) < 0.001 &&
        uploadSubAfter.downloadUsedMb === uploadSubBefore.downloadUsedMb),
      { result: uploadOnlyResult, before: uploadSubBefore?.uploadUsedMb, after: uploadSubAfter?.uploadUsedMb,
        downloadBefore: uploadSubBefore?.downloadUsedMb, downloadAfter: uploadSubAfter?.downloadUsedMb });

    const beforeMacMismatch = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subBeforeMacMismatch = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const macMismatch = await ingestAccounting({
      statusType: "INTERIM",
      sessionKey: accountingFixture.sessionKey,
      userName: code,
      nasIdentifier: NAS_CODE,
      radiusSourceIp: "127.0.0.1",
      inputOctets: Math.round(11 * 1048576),
      outputOctets: Math.round(21 * 1048576),
      sessionTimeSec: 102,
      callingStationId: "02:00:00:00:00:02",
    });
    const afterMacMismatch = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subAfterMacMismatch = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("changed Calling-Station-Id cannot retarget an existing session",
      macMismatch.anomaly === "CALLING_STATION_MISMATCH" &&
        afterMacMismatch?.callingStationId === beforeMacMismatch?.callingStationId &&
        afterMacMismatch?.inputOctetsMb === beforeMacMismatch?.inputOctetsMb &&
        afterMacMismatch?.outputOctetsMb === beforeMacMismatch?.outputOctetsMb &&
        subAfterMacMismatch?.dataUsedMb === subBeforeMacMismatch?.dataUsedMb,
      { result: macMismatch, before: beforeMacMismatch, after: afterMacMismatch,
        usageBefore: subBeforeMacMismatch?.dataUsedMb, usageAfter: subAfterMacMismatch?.dataUsedMb });

    // Acct-Output-Octets is bytes sent TO the client: subscriber download.
    const downloadSubBefore = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const downloadOnlyResult = await processAccountingEvent({
      sessionKey: accountingFixture.sessionKey,
      eventType: "INTERIM",
      inputOctetsMb: 11,
      outputOctetsMb: 21,
      sessionTimeSec: 102,
      reportedAt: new Date(),
    });
    const downloadSubAfter = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("download-only Interim increments download usage, not upload usage",
      Boolean(downloadOnlyResult.processed && downloadSubBefore && downloadSubAfter &&
        Math.abs(downloadSubAfter.downloadUsedMb - downloadSubBefore.downloadUsedMb - 1) < 0.001 &&
        downloadSubAfter.uploadUsedMb === downloadSubBefore.uploadUsedMb &&
        Math.abs(downloadSubAfter.dataUsedMb - downloadSubBefore.dataUsedMb - 1) < 0.001),
      { result: downloadOnlyResult, downloadBefore: downloadSubBefore?.downloadUsedMb,
        downloadAfter: downloadSubAfter?.downloadUsedMb, uploadBefore: downloadSubBefore?.uploadUsedMb,
        uploadAfter: downloadSubAfter?.uploadUsedMb });

    // RADIUS may omit one octet attribute. It must remain undefined, not zero.
    const beforeMissingOctets = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subBeforeMissingOctets = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const missingOutputResult = await ingestAccounting({
      statusType: "INTERIM",
      sessionKey: accountingFixture.sessionKey,
      userName: code,
      nasIdentifier: NAS_CODE,
      radiusSourceIp: "127.0.0.1",
      inputOctets: Math.round(11 * 1048576),
      sessionTimeSec: 103,
      reportedAt: new Date(),
    });
    const afterMissingOctets = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subAfterMissingOctets = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("missing output octets preserve the previous counter and upload usage",
      missingOutputResult.processed === true &&
        afterMissingOctets?.outputOctetsMb === beforeMissingOctets?.outputOctetsMb &&
        subAfterMissingOctets?.uploadUsedMb === subBeforeMissingOctets?.uploadUsedMb,
      { result: missingOutputResult, outputBefore: beforeMissingOctets?.outputOctetsMb,
        outputAfter: afterMissingOctets?.outputOctetsMb,
        uploadBefore: subBeforeMissingOctets?.uploadUsedMb, uploadAfter: subAfterMissingOctets?.uploadUsedMb });

    // A delayed pre-reset packet must not be mistaken for a new counter epoch.
    const beforeTimeRegression = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subBeforeTimeRegression = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const timeRegressionResult = await ingestAccounting({
      statusType: "INTERIM",
      sessionKey: accountingFixture.sessionKey,
      userName: code,
      nasIdentifier: NAS_CODE,
      radiusSourceIp: "127.0.0.1",
      inputOctets: Math.round(60 * 1048576),
      outputOctets: Math.round(70 * 1048576),
      sessionTimeSec: 100,
      acctDelayTimeSec: 600,
    });
    const afterTimeRegression = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subAfterTimeRegression = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("delayed/regressed Interim is recorded but cannot reset counters or double-charge usage",
      timeRegressionResult.anomaly === "SESSION_TIME_REGRESSION" &&
        afterTimeRegression?.inputOctetsMb === beforeTimeRegression?.inputOctetsMb &&
        afterTimeRegression?.outputOctetsMb === beforeTimeRegression?.outputOctetsMb &&
        subAfterTimeRegression?.dataUsedMb === subBeforeTimeRegression?.dataUsedMb,
      { result: timeRegressionResult, before: beforeTimeRegression, after: afterTimeRegression,
        usageBefore: subBeforeTimeRegression?.dataUsedMb, usageAfter: subAfterTimeRegression?.dataUsedMb });

    // Lower octets with unchanged Acct-Session-Time are ambiguous; fail closed.
    const beforeUnconfirmedReset = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subBeforeUnconfirmedReset = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const unconfirmedReset = await ingestAccounting({
      statusType: "INTERIM",
      sessionKey: accountingFixture.sessionKey,
      userName: code,
      nasIdentifier: NAS_CODE,
      radiusSourceIp: "127.0.0.1",
      inputOctets: Math.round(9.5 * 1048576),
      outputOctets: Math.round(19.5 * 1048576),
      sessionTimeSec: 103,
    });
    const afterUnconfirmedReset = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subAfterUnconfirmedReset = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("counter decrease without session-time advance is rejected without double charging",
      unconfirmedReset.anomaly === "COUNTER_RESET_UNCONFIRMED" &&
        afterUnconfirmedReset?.inputOctetsMb === beforeUnconfirmedReset?.inputOctetsMb &&
        afterUnconfirmedReset?.outputOctetsMb === beforeUnconfirmedReset?.outputOctetsMb &&
        subAfterUnconfirmedReset?.dataUsedMb === subBeforeUnconfirmedReset?.dataUsedMb,
      { result: unconfirmedReset, before: beforeUnconfirmedReset, after: afterUnconfirmedReset,
        usageBefore: subBeforeUnconfirmedReset?.dataUsedMb, usageAfter: subAfterUnconfirmedReset?.dataUsedMb });

    // A lower octet counter with strictly advanced Acct-Session-Time is a
    // confirmed new counter epoch. Move the baseline once, then charge only
    // subsequent deltas; never re-charge the full reset counter each Interim.
    const beforeConfirmedReset = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const confirmedReset = await processAccountingEvent({
      sessionKey: accountingFixture.sessionKey,
      eventType: "INTERIM",
      inputOctetsMb: 1,
      outputOctetsMb: 2,
      sessionTimeSec: 104,
      reportedAt: new Date(),
    });
    const afterConfirmedReset = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subAfterConfirmedReset = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("confirmed counter reset advances to the new epoch and charges its counters once",
      confirmedReset.processed === true && confirmedReset.anomaly === "COUNTER_RESET" &&
        afterConfirmedReset?.inputOctetsMb === 1 && afterConfirmedReset?.outputOctetsMb === 2 &&
        Boolean(beforeConfirmedReset && subAfterConfirmedReset &&
          Math.abs(subAfterConfirmedReset.dataUsedMb - beforeConfirmedReset.dataUsedMb - 3) < 0.001),
      { result: confirmedReset, session: afterConfirmedReset,
        usageBefore: beforeConfirmedReset?.dataUsedMb, usageAfter: subAfterConfirmedReset?.dataUsedMb });

    const beforePostReset = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const postResetInterim = await processAccountingEvent({
      sessionKey: accountingFixture.sessionKey,
      eventType: "INTERIM",
      inputOctetsMb: 2,
      outputOctetsMb: 3,
      sessionTimeSec: 105,
      reportedAt: new Date(),
    });
    const afterPostReset = await db.radiusSession.findUnique({ where: { id: accountingFixture.id } });
    const subAfterPostReset = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("post-reset Interim charges only the delta since the new baseline",
      postResetInterim.processed === true &&
        afterPostReset?.inputOctetsMb === 2 && afterPostReset?.outputOctetsMb === 3 &&
        Boolean(beforePostReset && subAfterPostReset &&
          Math.abs(subAfterPostReset.dataUsedMb - beforePostReset.dataUsedMb - 2) < 0.001),
      { result: postResetInterim, session: afterPostReset,
        usageBefore: beforePostReset?.dataUsedMb, usageAfter: subAfterPostReset?.dataUsedMb });
  } finally {
    // Keep the fixture hermetic: restore subscriber counters and entitlements,
    // then remove its accounting history and synthetic session.
    await db.$transaction(async (tx) => {
      await tx.radiusAccounting.deleteMany({ where: { sessionId: accountingFixture.id } });
      await tx.radiusSession.delete({ where: { id: accountingFixture.id } });
      await tx.subscription.update({
        where: { id: subscriptionBefore.id },
        data: {
          dataUsedMb: subscriptionBefore.dataUsedMb,
          downloadUsedMb: subscriptionBefore.downloadUsedMb,
          uploadUsedMb: subscriptionBefore.uploadUsedMb,
          promoDataUsedMb: subscriptionBefore.promoDataUsedMb,
          promoDownloadUsedMb: subscriptionBefore.promoDownloadUsedMb,
          promoUploadUsedMb: subscriptionBefore.promoUploadUsedMb,
          rolloverUsedMb: subscriptionBefore.rolloverUsedMb,
          fupPolicyId: subscriptionBefore.fupPolicyId,
          fupState: subscriptionBefore.fupState,
        },
      });
      for (const entitlement of entitlementSnapshots) {
        await tx.promotionalEntitlement.update({
          where: { id: entitlement.id },
          data: { dataMbUsed: entitlement.dataMbUsed },
        });
      }
    });
  }

  // Isolate lifecycle accounting on a synthetic NAS so this regression
  // cannot stale the real bench session used by the portal/CoA checks below.
  const lifecycleNas = await db.nASDevice.create({
    data: {
      code: "NAS-LIFECYCLE-" + randomBytes(4).toString("hex").toUpperCase(),
      name: "Lifecycle regression fixture",
      vendor: "MIKROTIK",
      ipAddress: "127.0.0.2",
      site: "TEST",
      status: "ONLINE",
    },
  });
  let lifecycleSessionId: string | null = null;
  let freshLifecycleSessionId: string | null = null;
  try {
    const lifecycleSession = await db.radiusSession.create({
      data: {
        sessionKey: "TEST-LIFECYCLE-" + randomBytes(16).toString("hex"),
        acctSessionId: "acct-lifecycle-" + randomBytes(8).toString("hex"),
        subscriptionId: subscriptionBefore.id,
        serviceId: liveSession.serviceId,
        username: code,
        nasDeviceId: lifecycleNas.id,
        status: "ACTIVE",
        startedAt: new Date(Date.now() - 10 * 60_000),
        lastUpdateAt: new Date(Date.now() - 5 * 60_000),
      },
    });
    lifecycleSessionId = lifecycleSession.id;
    const freshLifecycleSession = await db.radiusSession.create({
      data: {
        sessionKey: "TEST-LIFECYCLE-FRESH-" + randomBytes(16).toString("hex"),
        acctSessionId: "acct-lifecycle-fresh-" + randomBytes(8).toString("hex"),
        subscriptionId: subscriptionBefore.id,
        serviceId: liveSession.serviceId,
        username: code,
        nasDeviceId: lifecycleNas.id,
        status: "ACTIVE",
        startedAt: new Date(),
        lastUpdateAt: new Date(),
      },
    });
    freshLifecycleSessionId = freshLifecycleSession.id;

    // A different, correctly registered NAS must not invent accounting for a
    // hotspot service provisioned on the bench NAS.
    const foreignSessionKey = "TEST-FOREIGN-NAS-" + randomBytes(16).toString("hex");
    const beforeForeignUsage = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    const foreignNasAccounting = await ingestAccounting({
      statusType: "START",
      sessionKey: foreignSessionKey,
      acctSessionId: "acct-foreign-" + randomBytes(8).toString("hex"),
      userName: code,
      nasIdentifier: lifecycleNas.code,
      radiusSourceIp: lifecycleNas.ipAddress,
      callingStationId: CLIENT_MAC,
      inputOctets: 1_048_576,
      sessionTimeSec: 1,
    });
    const foreignSession = await db.radiusSession.findUnique({ where: { sessionKey: foreignSessionKey } });
    const afterForeignUsage = await db.subscription.findUnique({ where: { id: subscriptionBefore.id } });
    check("registered foreign NAS cannot create accounting for another NAS's hotspot service",
      foreignNasAccounting.processed === false && foreignNasAccounting.anomaly === "SESSION_NAS_MISMATCH" &&
        foreignSession === null && beforeForeignUsage?.dataUsedMb === afterForeignUsage?.dataUsedMb,
      { result: foreignNasAccounting, sessionCreated: Boolean(foreignSession),
        usageBefore: beforeForeignUsage?.dataUsedMb, usageAfter: afterForeignUsage?.dataUsedMb });

    const lifecycleResult = await ingestAccounting({
      statusType: "ACCOUNTING_OFF",
      sessionKey: "",
      userName: "",
      nasIdentifier: lifecycleNas.code,
      radiusSourceIp: lifecycleNas.ipAddress,
      acctDelayTimeSec: 120,
    });
    const lifecycleAfter = await db.radiusSession.findUnique({ where: { id: lifecycleSession.id } });
    const freshLifecycleAfter = await db.radiusSession.findUnique({ where: { id: freshLifecycleSession.id } });
    check("delayed Accounting-Off stales only older sessions and preserves newer sessions",
      lifecycleResult.processed === true && lifecycleAfter?.status === "STALE" && freshLifecycleAfter?.status === "ACTIVE",
      { result: lifecycleResult, olderSessionStatus: lifecycleAfter?.status, newerSessionStatus: freshLifecycleAfter?.status });
  } finally {
    if (lifecycleSessionId) await db.radiusSession.deleteMany({ where: { id: lifecycleSessionId } });
    if (freshLifecycleSessionId) await db.radiusSession.deleteMany({ where: { id: freshLifecycleSessionId } });
    await db.nASDevice.delete({ where: { id: lifecycleNas.id } });
  }

  const portalStatus = await api(`/api/hotspot/status?mac=${CLIENT_MAC}&ip=${encodeURIComponent(CLIENT_IP)}&nas=${encodeURIComponent(NAS_CODE)}`);
  check("device status online for the walk-in visitor card", portalStatus.body.data?.online === true, portalStatus.body);
  check("public captive portal status exposes only minimal online state",
    portalStatus.body.data?.online === true &&
      Object.keys(portalStatus.body.data).sort().join(",") === "online" &&
      !JSON.stringify(portalStatus.body).match(/allowance|remainingMb|usedMb|promo|plan/i),
    portalStatus.body);

  // -------------------------------------------------------- 8. RADIUS CoA leg (RADIUS_COA)
  await db.nASDevice.update({ where: { id: bench.id }, data: { apiBaseUri: null, apiUsername: null, apiSecret: null } });
  // Enable only the RADIUS category in this isolated lab process so lifecycle
  // events can be asserted without changing the separately running app.
  process.env.HFX_LOG_ENABLED = "1";
  process.env.HFX_LOG_RADIUS_ENABLED = "1";
  process.env.HFX_LOG_FINGERPRINT_SECRET = "a".repeat(64);
  const speedLogs = captureCoaLogEvents();
  const speed = await dispatchEnforcement({
    operation: "COA_SPEED_CHANGE", nasDeviceId: bench.id, subscriptionId: undefined,
    networkIdentity: CLIENT_MAC, radiusUserName: code, sessionKey: sid,
    downloadKbps: 8192, uploadKbps: 2048, detail: "Bench speed change (plan upgrade)",
  });
  speedLogs.restore();
  const speedEventNames = speedLogs.events.map(event => event.event);
  const speedEventJson = JSON.stringify(speedLogs.events);
  check("CoA structured lifecycle emits correlated request-start and validated ACK events",
    speedEventNames.includes("radius.coa.request_started") && speedEventNames.includes("radius.coa.ack_validated")
      && speedLogs.events.every(event => event.correlationId === speed.correlationId),
    speedLogs.events);
  check("CoA structured events include a keyed NAS fingerprint and exclude raw NAS/subscriber/session/secret values",
    speedLogs.events.some(event => typeof event.nasFingerprint === "string" && /^[0-9a-f]{16}$/.test(String(event.nasFingerprint)))
      && !speedEventJson.includes("127.0.0.1") && !speedEventJson.includes(COA_SECRET)
      && !speedEventJson.includes(code) && !speedEventJson.includes(sid) && !speedEventJson.includes(CLIENT_MAC),
    speedLogs.events);
  check("RADIUS CoA speed change → validated CoA-ACK (Response Authenticator per RFC 5176 §4.2)",
    speed.status === "SUCCESS" && speed.adapter === "RADIUS_COA" && /CoA-ACK/.test(speed.detail), speed);
  const st1 = await simStatus();
  // the CoA VSA carries plain kbps ("2048/8192") — the authorize path sends the "k"-suffixed form
  check("NAS applied the new rate limit on the live session", st1.sessions[0]?.rate_limit === "2048/8192", st1.sessions[0]);

  const log1 = await db.enforcementLog.findFirst({ where: { nasDeviceId: bench.id, operation: "COA_SPEED_CHANGE" }, orderBy: { createdAt: "desc" } });
  check("EnforcementLog records the real adapter (BR-037 evidence)", log1?.adapter === "RADIUS_COA" && log1?.status === "SUCCESS", log1);
  check("CoA enforcement attempt has a correlation ID, duration and attempt number",
    Boolean(speed.correlationId) && typeof speed.durationMs === "number" &&
      log1?.correlationId === speed.correlationId && log1?.durationMs === speed.durationMs && log1?.attempts === 1,
    { returned: { correlationId: speed.correlationId, durationMs: speed.durationMs }, persisted: log1 });

  // -------------------------------------------------------- 9. CoA negative: unknown session NAKs
  const nakLogs = captureCoaLogEvents();
  const bad = await dispatchEnforcement({
    operation: "DISCONNECT", nasDeviceId: bench.id,
    radiusUserName: "unknown-voucher", sessionKey: "unknown-session",
    detail: "Bench negative — session that never existed",
  });
  nakLogs.restore();
  check("authenticated Disconnect-NAK is visible as a correlated structured failure",
    nakLogs.events.some(event => event.event === "radius.coa.nak_validated" && event.correlationId === bad.correlationId),
    nakLogs.events);
  const badLog = await db.enforcementLog.findFirst({ where: { nasDeviceId: bench.id, operation: "DISCONNECT", status: "FAILED" }, orderBy: { createdAt: "desc" } });
  check("CoA Disconnect for an unknown session → NAK → dispatch recorded FAILED (BR-037, never a silent success)",
    bad.status === "FAILED" && bad.adapter === "RADIUS_COA" && badLog?.status === "FAILED", bad);
  check("failed CoA attempt is also correlated and timed",
    Boolean(bad.correlationId) && typeof bad.durationMs === "number" &&
      badLog?.correlationId === bad.correlationId && badLog?.durationMs === bad.durationMs,
    { returned: bad, persisted: badLog });

  // -------------------------------------------------------- 10. CoA disconnect of the live session
  const disconnectLogs = captureCoaLogEvents();
  const disc = await dispatchEnforcement({
    operation: "DISCONNECT", nasDeviceId: bench.id,
    radiusUserName: code, sessionKey: sid, detail: "Bench disconnect (FUP BLOCK emulation)",
  });
  disconnectLogs.restore();
  check("Disconnect-ACK is separately recorded with the same enforcement correlation ID",
    disconnectLogs.events.some(event => event.event === "radius.coa.ack_validated" && event.correlationId === disc.correlationId),
    disconnectLogs.events);
  check("RADIUS CoA Disconnect → Disconnect-ACK, NAS closes the hotspot session", disc.status === "SUCCESS" && disc.adapter === "RADIUS_COA", disc);
  let stopped: { status: string; sessionTimeSec: number } | null = null;
  for (let i = 0; i < 15; i++) {
    stopped = await db.radiusSession.findFirst({ where: { username: code, nasDeviceId: bench.id }, orderBy: { startedAt: "desc" } });
    if (stopped?.status === "STOPPED") break;
    await new Promise(r => setTimeout(r, 400));
  }
  check("NAS sent Accounting-Stop on the CoA disconnect → RadiusSession STOPPED with session time",
    stopped?.status === "STOPPED" && (stopped?.sessionTimeSec ?? 0) > 0, stopped);

  // A delayed Interim after a terminal Stop must not resurrect the session or
  // charge counters again, even if it reports larger cumulative octet values.
  const stoppedSession = await db.radiusSession.findFirst({
    where: { username: code, nasDeviceId: bench.id, status: "STOPPED" },
    orderBy: { startedAt: "desc" },
  });
  const beforeLateSub = stoppedSession?.subscriptionId
    ? await db.subscription.findUnique({ where: { id: stoppedSession.subscriptionId } })
    : null;
  const lateInterim = stoppedSession
    ? await processAccountingEvent({
        sessionKey: stoppedSession.sessionKey,
        eventType: "INTERIM",
        inputOctetsMb: stoppedSession.inputOctetsMb + 100,
        outputOctetsMb: stoppedSession.outputOctetsMb + 100,
        reportedAt: new Date(),
      })
    : null;
  const afterLateSession = stoppedSession
    ? await db.radiusSession.findUnique({ where: { id: stoppedSession.id } })
    : null;
  const afterLateSub = stoppedSession?.subscriptionId
    ? await db.subscription.findUnique({ where: { id: stoppedSession.subscriptionId } })
    : null;
  check("late Interim after Stop is rejected without session resurrection or extra usage",
    lateInterim?.anomaly === "LATE_EVENT_AFTER_STOP" &&
      afterLateSession?.status === "STOPPED" &&
      afterLateSession.inputOctetsMb === stoppedSession?.inputOctetsMb &&
      afterLateSession.outputOctetsMb === stoppedSession?.outputOctetsMb &&
      (!beforeLateSub || (afterLateSub?.dataUsedMb === beforeLateSub.dataUsedMb &&
        afterLateSub.uploadUsedMb === beforeLateSub.uploadUsedMb &&
        afterLateSub.downloadUsedMb === beforeLateSub.downloadUsedMb)),
    { result: lateInterim, sessionBefore: stoppedSession, sessionAfter: afterLateSession,
      usageBefore: beforeLateSub?.dataUsedMb, usageAfter: afterLateSub?.dataUsedMb });

  const duplicateStop = stoppedSession
    ? await processAccountingEvent({
        sessionKey: stoppedSession.sessionKey,
        eventType: "STOP",
        inputOctetsMb: stoppedSession.inputOctetsMb,
        outputOctetsMb: stoppedSession.outputOctetsMb,
        sessionTimeSec: stoppedSession.sessionTimeSec,
        reportedAt: new Date(),
      })
    : null;
  const changedLateStop = stoppedSession
    ? await processAccountingEvent({
        sessionKey: stoppedSession.sessionKey,
        eventType: "STOP",
        inputOctetsMb: stoppedSession.inputOctetsMb + 100,
        outputOctetsMb: stoppedSession.outputOctetsMb + 100,
        sessionTimeSec: stoppedSession.sessionTimeSec + 1,
        reportedAt: new Date(Date.now() + 1),
      })
    : null;
  const afterStopReplay = stoppedSession
    ? await db.radiusSession.findUnique({ where: { id: stoppedSession.id } })
    : null;
  check("terminal Stop replay is idempotent and a higher late Stop cannot mutate usage",
    duplicateStop?.anomaly === "DUPLICATE" &&
      changedLateStop?.anomaly === "LATE_EVENT_AFTER_STOP" &&
      afterStopReplay?.inputOctetsMb === stoppedSession?.inputOctetsMb &&
      afterStopReplay?.outputOctetsMb === stoppedSession?.outputOctetsMb,
    { duplicateStop, changedLateStop, before: stoppedSession, after: afterStopReplay });

  const st2 = await simStatus();
  check("no hotspot sessions left online on the NAS", (st2.sessions as unknown[]).length === 0, st2.sessions);
  const subAfter = await db.subscription.findFirst({ where: { reference: subRef ?? "___" } });
  check("plan entitlement untouched by the disconnect (the subscription still runs — only the session ended)",
    subAfter?.status === "ACTIVE", subAfter);

  // -------------------------------------------------------- 11. RouterOS REST leg (MIKROTIK_API)
  await db.nASDevice.update({
    where: { id: bench.id },
    data: { apiBaseUri: `http://127.0.0.1:${REST_PORT}`, apiUsername: "hfx-api", apiSecret: API_SECRET },
  });

  const hotspotProvision = await dispatchEnforcement({
    operation: "PROVISION", nasDeviceId: bench.id, serviceType: "HOTSPOT",
    networkIdentity: CLIENT_MAC, downloadKbps: 4096, uploadKbps: 1024,
    detail: "Negative bench case — HotSpot must not be provisioned as PPP",
  });
  const afterRejectedProvision = await simStatus();
  check("HotSpot PROVISION is rejected instead of patching a PPP secret or queue",
    hotspotProvision.status === "FAILED" && afterRejectedProvision.rest.ppp_secret["rate-limit"] === "4096k/10240k",
    { outcome: hotspotProvision, rest: afterRejectedProvision.rest });

  // Re-authenticate after the CoA stop, then prove the REST path can target a
  // HotSpot MAC without touching a similarly named PPP active session.
  const macReauth = await authenticateViaChap(code);
  const macReauthBody = macReauth.body;
  check("RouterOS HotSpot REST MAC test has a fresh active RADIUS session",
    macReauth.handbackStatus === 200 && macReauth.status === 200 && macReauthBody.authenticated === true,
    { handbackStatus: macReauth.handbackStatus, status: macReauth.status, body: macReauthBody });
  const untypedDisconnect = await dispatchEnforcement({
    operation: "DISCONNECT", nasDeviceId: bench.id, networkIdentity: CLIENT_MAC,
    detail: "Negative bench case — untyped REST identity must not guess a service",
  });
  const afterUntypedDisconnect = await simStatus();
  check("RouterOS REST refuses an untyped disconnect and leaves both services untouched",
    untypedDisconnect.status === "FAILED" && afterUntypedDisconnect.rest.hotspot_active.length === 1
      && afterUntypedDisconnect.rest.ppp_active !== null,
    { outcome: untypedDisconnect, rest: afterUntypedDisconnect.rest });
  const restHotspotMac = await dispatchEnforcement({
    operation: "DISCONNECT", nasDeviceId: bench.id,
    disconnectTarget: { kind: "HOTSPOT_MAC", value: CLIENT_MAC },
    detail: "Bench HotSpot disconnect by device MAC",
  });
  let restHotspotState = await simStatus();
  check("RouterOS REST disconnect by HotSpot MAC removes only the HotSpot session",
    restHotspotMac.status === "SUCCESS" && restHotspotState.rest.hotspot_active.length === 0
      && restHotspotState.rest.ppp_active !== null && restHotspotState.sessions.length === 0,
    { outcome: restHotspotMac, rest: restHotspotState.rest, sessions: restHotspotState.sessions });

  const userReauth = await authenticateViaChap(code);
  const userReauthBody = userReauth.body;
  check("RouterOS HotSpot REST username test has a fresh active RADIUS session",
    userReauth.handbackStatus === 200 && userReauth.status === 200 && userReauthBody.authenticated === true,
    { handbackStatus: userReauth.handbackStatus, status: userReauth.status, body: userReauthBody });
  const restHotspotUser = await dispatchEnforcement({
    operation: "DISCONNECT", nasDeviceId: bench.id,
    disconnectTarget: { kind: "HOTSPOT_USERNAME", value: code },
    detail: "Bench HotSpot disconnect by voucher username",
  });
  restHotspotState = await simStatus();
  check("RouterOS REST disconnect by HotSpot username removes the voucher session only",
    restHotspotUser.status === "SUCCESS" && restHotspotState.rest.hotspot_active.length === 0
      && restHotspotState.rest.ppp_active !== null && restHotspotState.sessions.length === 0,
    { outcome: restHotspotUser, rest: restHotspotState.rest, sessions: restHotspotState.sessions });
  const restSpeed = await dispatchEnforcement({
    operation: "COA_SPEED_CHANGE", nasDeviceId: bench.id,
    networkIdentity: CLIENT_MAC, downloadKbps: 4096, uploadKbps: 1024,
    detail: "Bench speed change via RouterOS REST",
  });
  const st3 = await simStatus();
  check("RouterOS REST (MIKROTIK_API) — PPP secret rate-limit patched on the box",
    restSpeed.status === "SUCCESS" && restSpeed.adapter === "MIKROTIK_API" && /RouterOS REST/.test(restSpeed.detail)
      && st3.rest.ppp_secret["rate-limit"] === "1024k/4096k", { restSpeed, rest: st3.rest });

  const { listName: socialList, rules: socialRules } = buildSocialRuleset(["WHATSAPP"]);
  const socialApply = await dispatchEnforcement({
    operation: "SOCIAL_SCOPE_APPLY", nasDeviceId: bench.id,
    socialListName: socialList, socialApps: ["WHATSAPP"],
    detail: "Bench staged social ruleset apply",
  });
  let socialState = await simStatus();
  check("RouterOS REST stages the social rules before the existing forward-chain accept rule",
    socialApply.status === "SUCCESS" && socialState.rest.firewall_rules.length === socialRules.length + 1
      && socialState.rest.firewall_rules.slice(0, socialRules.length).every((row: any) => row.comment === `hfx-social:${socialList}`)
      && socialState.rest.firewall_rules[socialRules.length - 1]?.action === "drop"
      && socialState.rest.firewall_rules[socialRules.length]?.comment === "defconf: accept established",
    { outcome: socialApply, rules: socialState.rest.firewall_rules });
  const socialApplyAgain = await dispatchEnforcement({
    operation: "SOCIAL_SCOPE_APPLY", nasDeviceId: bench.id,
    socialListName: socialList, socialApps: ["WHATSAPP"],
    detail: "Bench social ruleset idempotency",
  });
  socialState = await simStatus();
  check("Social ruleset re-apply is idempotent (no duplicate RouterOS rules)",
    socialApplyAgain.status === "SUCCESS" && socialState.rest.firewall_rules.length === socialRules.length + 1,
    { outcome: socialApplyAgain, count: socialState.rest.firewall_rules.length });
  const socialRemove = await dispatchEnforcement({
    operation: "SOCIAL_SCOPE_REMOVE", nasDeviceId: bench.id,
    socialListName: socialList,
    detail: "Bench social ruleset removal",
  });
  socialState = await simStatus();
  check("Social ruleset removal is verified while preserving the pre-existing firewall rule",
    socialRemove.status === "SUCCESS" && socialState.rest.firewall_rules.length === 1
      && socialState.rest.firewall_rules[0]?.comment === "defconf: accept established",
    { outcome: socialRemove, rules: socialState.rest.firewall_rules });

  const restDisc = await dispatchEnforcement({
    operation: "DISCONNECT", nasDeviceId: bench.id,
    disconnectTarget: { kind: "PPPOE_USERNAME", value: CLIENT_MAC },
    detail: "Bench disconnect via REST",
  });
  const st4 = await simStatus();
  check("RouterOS REST disconnect — active session removed from /rest/ppp/active",
    restDisc.status === "SUCCESS" && restDisc.adapter === "MIKROTIK_API" && st4.rest.ppp_active === null, restDisc);

  // -------------------------------------------------------- 11b. BR-016 device binding — a used code works only on the device that used it
  console.log(`${stamp()} == leg 9b: device binding (BR-016) — the thrown-away voucher paper must not work`);
  const foreignMac = "AA-BB-CC-DD-EE-F1"; // second device, different MAC dialect on purpose
  const foreignChallenge = await issueChapContext(foreignMac);
  const foreignPortal = await api("/api/hotspot/connect", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.88" },
    body: JSON.stringify({ code, mac: foreignMac, ip: "10.5.50.42", nas: NAS_CODE, chapIdHex: foreignChallenge.chapIdHex, chapChallengeHex: foreignChallenge.chapChallengeHex }),
  });
  check("portal connect: SAME live code from a DIFFERENT device → explained DEVICE_MISMATCH refusal (422)",
    foreignPortal.status === 422 && foreignPortal.body?.error?.code === "DEVICE_MISMATCH", foreignPortal.body);
  const mismatchAudit = await db.auditLog.findFirst({
    where: { action: "HOTSPOT_DEVICE_MISMATCH" },
    orderBy: { createdAt: "desc" },
  });
  check("the attempted take-over is audited with bound vs attempted device",
    Boolean(mismatchAudit) && (mismatchAudit!.afterJson ?? "").includes("AA:BB:CC:DD:EE:F1"), mismatchAudit?.afterJson);
  const foreignHandback = await requestChapHandback(code, foreignChallenge, CLIENT_MAC);
  const foreignData = foreignHandback.body?.data as Record<string, string> | undefined;
  const foreignLogin = foreignData
    ? await submitChapHandback(foreignData, foreignMac)
    : { status: foreignHandback.status, body: foreignHandback.body };
  const foreignBody = foreignLogin.body;
  check("NAS CHAP POST with the same code but the foreign MAC → real UDP CHAP Access-Request → Access-Reject",
    foreignHandback.status === 200 && foreignLogin.status === 403 && foreignBody?.radius === "reject",
    { handbackStatus: foreignHandback.status, status: foreignLogin.status, body: foreignBody });

  // -------------------------------------------------------- 12. RECONNECT (BR-015) through the same rail
  console.log(`${stamp()} == leg 10: RECONNECT (BR-015) — and BR-016 must not break the legitimate device`);
  const reconnectChallenge = await issueChapContext();
  const reconnect = await api("/api/hotspot/connect", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": XFF },
    body: JSON.stringify({ code, mac: CLIENT_MAC, ip: CLIENT_IP, nas: NAS_CODE, chapIdHex: reconnectChallenge.chapIdHex, chapChallengeHex: reconnectChallenge.chapChallengeHex }),
  });
  check("same code re-authenticates as RECONNECT (no second redemption) with a fresh hand-back",
    reconnect.body.data?.outcome === "RECONNECT" && reconnect.body.data?.redirect?.adapter === "MIKROTIK"
      && reconnect.body.data?.subscriptionReference === subRef, reconnect.body);
  const reconnectLogin = await authenticateViaChap(code);
  check("legitimate device completes the post-reconnect RouterOS CHAP + RADIUS round trip",
    reconnectLogin.handbackStatus === 200 && reconnectLogin.status === 200 && reconnectLogin.body?.authenticated === true,
    { handbackStatus: reconnectLogin.handbackStatus, status: reconnectLogin.status, body: reconnectLogin.body });

  if (failed) {
    const recentRadiusAudit = await db.auditLog.findMany({
      where: { action: { in: ["RADIUS_AUTH_REJECT", "RADIUS_AUTH_ACCEPT"] } },
      orderBy: { createdAt: "desc" }, take: 12,
      select: { action: true, afterJson: true, createdAt: true },
    });
    console.log("Recent RADIUS audit diagnostics (masked):", JSON.stringify(recentRadiusAudit));
    try {
      const state = await simStatus();
      const safeEvents = (state.events ?? []).map((event: string) => event.replace(/HFXV-[A-F0-9-]+/gi, "HFXV-[REDACTED]"));
      console.log("Recent NAS simulator events (masked):", JSON.stringify(safeEvents.slice(-20)));
    } catch { /* simulator may already be unavailable */ }
  }
  console.log(`\n${stamp()} == summary ==\nsold ${codes.join(", ")}\nsubscription ${subRef}\nsessions on ${NAS_CODE}: Start → Interim → CoA speed → CoA Stop`);
  console.log(`FAILED: ${failed}`);
  process.exitCode = failed ? 1 : 0;
} catch (err) {
  // every failure must be attributed and the NAS always torn down — never a
  // silent mid-run crash that strands the bench box running
  failed++;
  console.error(`${stamp()} CRASH — ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n${err instanceof Error ? err.stack ?? "" : ""}`);
  console.log(`FAILED: ${failed}`);
  process.exitCode = 1;
} finally {
  cleanup();
  flushSimLogs();
}
await db.$disconnect();
