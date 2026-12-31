// §27 acceptance — My connection: the BR-043 customer plane. Proves live that
// the owner of a PPPoE line sees its own dial-in facts (username, provisioned
// secret as a FLAG only, BR-043 device binding, live session) and can reveal /
// rotate the secret through the audited, rate-limited credentials endpoint —
// while every adversarial gate holds:
//   the secret NEVER rides a summary or an audit row → reveal on an
//   unprovisioned line is null, not an error oracle → a foreign service id is
//   the same 404 as a missing one (no cross-account existence oracle) →
//   unauthenticated calls are 401 → HOTSPOT services carry no dial-in
//   credentials → the reveal rate limit trips (429) before the account/IP caps
//   → a rotation propagates to the REAL RADIUS rail: the old secret is
//   rejected on the wire, the new one accepted on the still-bound CPE.
//
// Prereq: bash scripts/dev/boot-portal-lab.sh   (app :3000 + FreeRADIUS :1812)
// Usage:  bun scripts/dev/verify-pppoe-connection.ts
import { PrismaClient } from "../../src/lib/prisma-client";
import { randomBytes, scryptSync, randomInt } from "node:crypto";

const db = new PrismaClient();
const BASE = "http://127.0.0.1:3000";
const TS = Date.now().toString().slice(-8);
const USER = `br047.${TS}`; // PPPoE username (Service.networkIdentity)
const MAC_A = "AA-BB-CC-DD-EE-0A"; // the CPE that owns the credentials
const LAB_NAS = "NAS-BENCH-01"; // loopback NAS created by verify-nas-wiring.ts
const CUSTOMER_EMAIL = `br047.${TS}@heedfx.ng`;
const CUSTOMER_PASS = "br047-portal-pass";

let failed = 0;
const t0 = Date.now();
function stamp(): string { return `[+${String(Math.round((Date.now() - t0) / 1000)).padStart(3, "0")}s]`; }
function check(label: string, cond: unknown, detail?: unknown): boolean {
  const ok = Boolean(cond);
  if (!ok) failed++;
  console.log(`${stamp()} ${ok ? "PASS" : "FAIL"}  ${label}${detail !== undefined && !ok ? ` — ${JSON.stringify(detail)}` : ""}`);
  return ok;
}
function stepIp(n: number): string { return `203.0.113.${n}`; } // unique XFF per leg — per-IP buckets never collide across runs

async function api(path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, res };
}

/** Customer-plane call with a Bearer session and a leg-unique XFF. */
async function custApi(token: string | null, path: string, init?: RequestInit, ip = stepIp(1)) {
  return api(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "X-Forwarded-For": ip,
      ...(init?.headers ?? {}),
    },
  });
}

async function login(email: string, password: string, ip: number): Promise<string> {
  const r = await custApi(null, "/api/mobile/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password, deviceLabel: "verify-pppoe-connection" }),
  }, stepIp(ip));
  if (r.status !== 200 || !r.body?.data?.token) throw new Error(`login failed: ${JSON.stringify(r.body)}`);
  return r.body.data.token as string;
}

/** One real UDP round trip through the lab FreeRADIUS server (radius_lab_client.py). */
async function radLab(args: string[], env?: Record<string, string>): Promise<{
  out: string;
  accept: boolean;
  reject: boolean;
  accountingResponse: boolean;
  authenticatorOk: boolean;
  replied: boolean;
}> {
  const proc = Bun.spawn(["python3", "-u", "scripts/dev/radius_lab_client.py", ...args], {
    env: { ...process.env, RADIUS_LAB_NAS: LAB_NAS, ...(env ?? {}) },
    stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  await proc.exited;
  return {
    out: out + (err ? `\n[stderr] ${err}` : ""),
    accept: out.includes("Access-Accept"),
    reject: out.includes("Access-Reject"),
    accountingResponse: out.includes("Accounting-Response"),
    authenticatorOk: /authenticator=OK/.test(out),
    replied: !out.includes("NO REPLY"),
  };
}

async function recentAudit(action: string): Promise<{ afterJson: string | null } | null> {
  return db.auditLog.findFirst({
    where: { action, createdAt: { gte: new Date(Date.now() - 120_000) } },
    orderBy: { createdAt: "desc" },
    select: { afterJson: true },
  });
}

function hashCustomerPasswordForFixture(pw: string): string {
  const salt = randomBytes(16).toString("hex");
  return `cfx2:${salt}:${scryptSync(pw, salt, 32).toString("hex")}`;
}

// ---------------------------------------------------------------- preflight
const pre = await api("/api/payments/config");
if (pre.status === 0 || pre.status >= 500) {
  console.log("app not reachable — run: bash scripts/dev/boot-portal-lab.sh");
  process.exit(1);
}

// ---------------------------------------------------------------- fixture
// The real UDP rail originates on loopback in CI. Use the dedicated bench NAS
// created by verify-nas-wiring.ts so the strict Packet-Src-IP check sees the
// exact registered address; never impersonate the production NAS-LKK-01 IP.
const labNas = await db.nASDevice.findUnique({
  where: { code: LAB_NAS }, select: { id: true, ipAddress: true, status: true },
});
if (!labNas || labNas.ipAddress !== "127.0.0.1" || labNas.status !== "ONLINE") {
  throw new Error("NAS-BENCH-01 must be provisioned ONLINE at 127.0.0.1 by verify-nas-wiring.ts before PPPoE RADIUS verification");
}
// Owner account: PPPOE line with NO secret provisioned yet (the self-service
// starting point) + a HOTSPOT line (must stay outside the credentials plane).
const cust = await db.customer.create({ data: { code: `HFX-C-B047${TS}`, name: "BR-047 connection bench", type: "RESIDENTIAL" } });
const account = await db.customerAccount.create({ data: { accountNumber: `HFX-A-B047${TS}`, customerId: cust.id, billingMode: "PREPAID" } });
await db.wallet.create({ data: { customerAccountId: account.id } });
await db.customerPortalUser.create({ data: { email: CUSTOMER_EMAIL, passwordHash: hashCustomerPasswordForFixture(CUSTOMER_PASS), customerAccountId: account.id } });
const service = await db.service.create({
  data: {
    code: `HFX-S-B047${TS}`, customerAccountId: account.id, name: "BR-047 probe line",
    locationText: "LAB", type: "PPPOE", status: "ACTIVE", nasDeviceId: labNas.id,
    networkIdentity: USER,
    radiusSecret: null, // deliberately unprovisioned — the portal sets the first secret itself
  },
});
const hotspotService = await db.service.create({
  data: {
    code: `HFX-S-B047H${TS}`, customerAccountId: account.id, name: "BR-047 hotspot line",
    locationText: "LAB", type: "HOTSPOT", status: "ACTIVE",
    networkIdentity: "AA-BB-CC-DD-EE-99",
  },
});
const product = await db.product.create({ data: { code: `B047PRD-${TS}`, name: "BR-047 probe plan", category: "FIXED_DATA", retailPrice: 0, status: "ACTIVE", downloadKbps: 10240, uploadKbps: 5120, validityDays: 30 } });
const sub = await db.subscription.create({ data: { reference: `SUB-B047${TS}`, customerAccountId: account.id, productId: product.id, serviceId: service.id, status: "ACTIVE", activationTime: new Date(), expiryTime: new Date(Date.now() + 30 * 864e5), priceAtPurchase: 0, dataAllowanceMb: 10240, dataUsedMb: 0, autoRenew: false } });
// A second account for the cross-customer isolation leg
const cust2 = await db.customer.create({ data: { code: `HFX-C-B047X${TS}`, name: "BR-047 outsider", type: "RESIDENTIAL" } });
const account2 = await db.customerAccount.create({ data: { accountNumber: `HFX-A-B047X${TS}`, customerId: cust2.id, billingMode: "PREPAID" } });
await db.wallet.create({ data: { customerAccountId: account2.id } });
const outsiderEmail = `br047x.${TS}@heedfx.ng`;
await db.customerPortalUser.create({ data: { email: outsiderEmail, passwordHash: hashCustomerPasswordForFixture(CUSTOMER_PASS), customerAccountId: account2.id } });
const service2 = await db.service.create({
  data: {
    code: `HFX-S-B047X${TS}`, customerAccountId: account2.id, name: "outsider line",
    locationText: "LAB", type: "PPPOE", status: "ACTIVE", networkIdentity: `br047x.${TS}`,
  },
});
console.log(`== fixture ${service.code} user=${USER} (no secret, unbound) + ${hotspotService.code} + outsider ${service2.code}`);

try {
  // ------------------------------------------------ 0. rails alive
  const alive = await radLab(["auth", "nosuchuser.br047", "wrongpass"]);
  if (!alive.replied) {
    console.log(`${stamp()} FAIL  lab FreeRADIUS did not reply — run: bash scripts/dev/boot-portal-lab.sh`);
    failed++;
    throw new Error("RADIUS rail down");
  }
  check("lab RADIUS rail returns a cryptographically verified Access-Reject over UDP",
    alive.reject && alive.authenticatorOk && alive.replied, alive.out);
  const token = await login(CUSTOMER_EMAIL, CUSTOMER_PASS, 2);
  check("owner portal session established (customer-plane identity)", Boolean(token));

  // ------------------------------------------------ 1. the connection block on the summary
  const list = await custApi(token, "/api/mobile/services", { method: "GET" }, stepIp(3));
  const summary = list.body?.data?.services?.find((s: { id: string }) => s.id === service.id);
  const hotspotSummary = list.body?.data?.services?.find((s: { id: string }) => s.id === hotspotService.id);
  const raw = JSON.stringify(list.body);
  check("GET services carries the connection block for the PPPOE line",
    list.status === 200 && summary?.connection?.username === USER, summary?.connection);
  check("unprovisioned line reports hasPassword=false, unbound, offline — no secret anywhere in the summary",
    summary?.connection?.hasPassword === false && summary?.connection?.boundDevice === null
      && summary?.connection?.session?.online === false && !raw.includes("radiusSecret")
      && summary?.connection?.password === undefined, summary?.connection);
  check("the HOTSPOT line carries no connection block (credentials plane is PPPOE-only)",
    hotspotSummary?.connection === null, hotspotSummary?.connection);

  // ------------------------------------------------ 2. reveal on an unprovisioned line
  const reveal0 = await custApi(token, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "REVEAL_PASSWORD" }),
  }, stepIp(4));
  check("REVEAL on an unprovisioned line → null secret (not an error, no oracle)",
    reveal0.status === 200 && reveal0.body?.data?.password === null, reveal0.body);
  const viewedAudit0 = await recentAudit("PPPOE_CREDENTIALS_VIEWED");
  check("the reveal is audited with provisioned=false and NO secret payload",
    Boolean(viewedAudit0) && (viewedAudit0!.afterJson ?? "").includes("\"provisioned\":false"), viewedAudit0?.afterJson);

  // ------------------------------------------------ 3. set the first secret (rotation-as-provisioning)
  const rotate1 = await custApi(token, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "ROTATE_PASSWORD" }),
  }, stepIp(5));
  const secret1: string | undefined = rotate1.body?.data?.password;
  check("ROTATE generates a 16-char unambiguous secret and returns it exactly once",
    rotate1.status === 200 && typeof secret1 === "string" && secret1.length === 16 && !/0|O|1|l|I/.test(secret1), secret1);
  const stored1 = await db.service.findUnique({ where: { id: service.id }, select: { radiusSecret: true } });
  check("the generated secret is what the line now verifies against",
    stored1?.radiusSecret === secret1, { expected: secret1, stored: stored1?.radiusSecret });
  const rotatedAudit = await recentAudit("PPPOE_CREDENTIALS_ROTATED");
  check("the rotation is audited WITHOUT the secret in the payload",
    Boolean(rotatedAudit) && !(rotatedAudit!.afterJson ?? "").includes(String(secret1)), rotatedAudit?.afterJson);
  const list2 = await custApi(token, "/api/mobile/services", { method: "GET" }, stepIp(6));
  const summary2 = list2.body?.data?.services?.find((s: { id: string }) => s.id === service.id);
  check("the summary afterwards shows hasPassword=true and still leaks no secret",
    summary2?.connection?.hasPassword === true && !JSON.stringify(list2.body).includes(String(secret1)), summary2?.connection);

  // ------------------------------------------------ 4. the rotated secret works on the REAL RADIUS rail (BR-043 integration intact)
  const firstUse = await radLab(["auth", USER, secret1!, MAC_A]);
  if (!firstUse.accept) {
    const rejectAudits = await db.auditLog.findMany({
      where: { action: "RADIUS_AUTH_REJECT", createdAt: { gte: new Date(Date.now() - 120_000) } },
      orderBy: { createdAt: "desc" }, take: 8,
      select: { entityType: true, entityId: true, afterJson: true },
    });
    console.log(`${stamp()} RADIUS reject diagnostics (no credential material): ${JSON.stringify(rejectAudits)}`);
  }
  check("dial-in with the rotated secret + CPE MAC → Access-Accept with valid response authenticator (BR-043 first use binds)",
    firstUse.accept && firstUse.authenticatorOk && firstUse.replied, { reply: firstUse.out });
  const boundRow = await db.service.findUnique({ where: { id: service.id }, select: { boundDeviceIdentity: true } });
  check("the customer-plane rotation did not disturb the one-device rule (bind lands)",
    boundRow?.boundDeviceIdentity === "AA:BB:CC:DD:EE:0A", boundRow);

  // ------------------------------------------------ 5. the session surfaces in the connection block
  const sessionKey = `br047-sess-${TS}`;
  const accountingStart = await radLab(["acct", USER, "start"], {
    RADIUS_LAB_SESSION: sessionKey,
    RADIUS_LAB_CALLING_STATION_ID: MAC_A,
  });
  check("RADIUS Accounting-Start receives Accounting-Response with a valid response authenticator",
    accountingStart.accountingResponse && accountingStart.authenticatorOk && accountingStart.replied,
    accountingStart.out);
  const acctAudit = await db.auditLog.findFirst({
    where: { action: "RADIUS_ACCOUNTING_EVENT", entityId: sessionKey },
    orderBy: { createdAt: "desc" }, select: { afterJson: true },
  });
  if (!acctAudit) {
    const recentAcctReject = await db.auditLog.findFirst({
      where: { action: "RADIUS_ACCOUNTING_TRANSPORT_REJECT", entityId: `NAS:${LAB_NAS}` },
      orderBy: { createdAt: "desc" }, select: { afterJson: true },
    });
    console.log(`${stamp()} accounting diagnostic: no session audit; event=${recentAcctReject?.afterJson ?? "no transport reject audit"}`);
  } else {
    console.log(`${stamp()} accounting diagnostic: ${acctAudit.afterJson}`);
  }
  let live: { id: string; status: string } | null = null;
  for (let i = 0; i < 40; i++) {
    live = await db.radiusSession.findFirst({
      where: { username: USER, nasDeviceId: labNas!.id, status: "ACTIVE" },
      orderBy: { startedAt: "desc" }, select: { id: true, status: true },
    });
    if (live) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  check("acct Start lands as a live ACTIVE session on the lab NAS", live?.status === "ACTIVE", live);
  const list3 = await custApi(token, "/api/mobile/services", { method: "GET" }, stepIp(7));
  const summary3 = list3.body?.data?.services?.find((s: { id: string }) => s.id === service.id);
  check("the connection block now shows the line ONLINE with the reporting NAS and bound device",
    summary3?.connection?.session?.online === true && summary3?.connection?.session?.nas === LAB_NAS
      && summary3?.connection?.boundDevice === "AA:BB:CC:DD:EE:0A", summary3?.connection?.session);

  // ------------------------------------------------ 6. reveal returns the live secret
  const reveal1 = await custApi(token, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "REVEAL_PASSWORD" }),
  }, stepIp(8));
  check("REVEAL returns the provisioned secret to the authenticated owner",
    reveal1.status === 200 && reveal1.body?.data?.password === secret1, { got: reveal1.body?.data?.password });

  // ------------------------------------------------ 7. adversarial gates
  const noAuth = await custApi(null, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "REVEAL_PASSWORD" }),
  }, stepIp(9));
  check("unauthenticated credentials call → 401", noAuth.status === 401, noAuth.body);

  const outsider = await login(outsiderEmail, CUSTOMER_PASS, 10);
  const foreign = await custApi(outsider, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "REVEAL_PASSWORD" }),
  }, stepIp(11));
  check("another customer's session on a foreign service id → 404, indistinguishable from missing (no existence oracle)",
    foreign.status === 404 && foreign.body?.error?.code === "NOT_FOUND", foreign.body);
  const foreignList = await custApi(outsider, "/api/mobile/services", { method: "GET" }, stepIp(12));
  const outsiderSummary = foreignList.body?.data?.services?.find((s: { id: string }) => s.id === service.id);
  check("the foreign line never appears in another customer's summary (ownership projection holds)",
    outsiderSummary === undefined, outsiderSummary);

  const wrongType = await custApi(token, `/api/mobile/services/${hotspotService.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "ROTATE_PASSWORD" }),
  }, stepIp(13));
  check("HOTSPOT service credentials attempt → VALIDATION (BR-043 plane is PPPOE-only)",
    wrongType.status === 400 && wrongType.body?.error?.code === "VALIDATION", wrongType.body);

  const badAction = await custApi(token, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "RESET_DEVICE_BINDING" }),
  }, stepIp(14));
  check("the staff-only binding reset action is NOT reachable on the customer plane",
    badAction.status === 400, badAction.body);

  // ------------------------------------------------ 8. the reveal rate limit trips (svc cap 5/h)
  let limited = false;
  let attempts = 0;
  for (attempts = 0; attempts < 10; attempts++) {
    const r = await custApi(token, `/api/mobile/services/${service.id}/credentials`, {
      method: "POST", body: JSON.stringify({ action: "REVEAL_PASSWORD" }),
    }, stepIp(15));
    if (r.status === 429) { limited = true; break; }
    if (r.status !== 200) { check("rate-limit hammer only saw 200s then 429", false, r.body); break; }
  }
  check("mining the secret trips the per-line reveal cap → 429 RATE_LIMITED",
    limited, { attempts, lastStatus: attempts });

  // ------------------------------------------------ 9. rotation propagates to the wire
  // The API intentionally rejects immediate repeats to prevent double-submit ambiguity.
  await new Promise((r) => setTimeout(r, 2_100));
  const rotate2 = await custApi(token, `/api/mobile/services/${service.id}/credentials`, {
    method: "POST", body: JSON.stringify({ action: "ROTATE_PASSWORD" }),
  }, stepIp(16));
  const secret2: string | undefined = rotate2.body?.data?.password;
  check("second rotation succeeds (within caps) and differs from the first",
    rotate2.status === 200 && typeof secret2 === "string" && secret2 !== secret1, secret2);
  // Let the just-issued credential settle before racing duplicate submissions.
  await new Promise((r) => setTimeout(r, 2_100));
  // Two simultaneous rotations must not return two credentials while only
  // one remains active. Exactly one compare-and-swap wins; the other is 409.
  const concurrentRotations = await Promise.all([17, 18].map((n) =>
    custApi(token, `/api/mobile/services/${service.id}/credentials`, {
      method: "POST", body: JSON.stringify({ action: "ROTATE_PASSWORD" }),
    }, stepIp(n)),
  ));
  const rotationStatuses = concurrentRotations.map((r) => r.status).sort((a, b) => a - b);
  const winningRotation = concurrentRotations.find((r) => r.status === 200);
  const finalSecret = winningRotation?.body?.data?.password as string | undefined;
  check("concurrent rotations produce one 200 and one 409 conflict",
    rotationStatuses[0] === 200 && rotationStatuses[1] === 409 && typeof finalSecret === "string",
    rotationStatuses);
  const persistedFinal = await db.service.findUnique({ where: { id: service.id }, select: { radiusSecret: true } });
  check("the only returned winning secret is the one persisted",
    !!finalSecret && persistedFinal?.radiusSecret === finalSecret, { returnedSecretMatchesStored: persistedFinal?.radiusSecret === finalSecret });

  const oldSecret = await radLab(["auth", USER, secret1!, MAC_A]);
  check("the OLD secret is rejected on the wire after rotation (BAD_PASSWORD, binding untouched)",
    oldSecret.reject, { reply: oldSecret.out });
  const newSecret = await radLab(["auth", USER, finalSecret ?? secret2!, MAC_A]);
  check("the winning NEW secret authenticates the SAME bound CPE (rotation ≠ unbinding)",
    newSecret.accept, { reply: newSecret.out });
  const boundAfter = await db.service.findUnique({ where: { id: service.id }, select: { boundDeviceIdentity: true } });
  check("the binding survived all rotations (customer plane cannot unbind itself)",
    boundAfter?.boundDeviceIdentity === "AA:BB:CC:DD:EE:0A", boundAfter);

  console.log(`\n${stamp()} == summary ==\nline ${service.code} user ${USER}\nsummary flag (no secret) → reveal/rotate audited → caps trip → rotation verified live over UDP\nFAILED: ${failed}`);
  process.exitCode = failed ? 1 : 0;
} catch (err) {
  failed++;
  console.error(`${stamp()} CRASH — ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n${err instanceof Error ? err.stack ?? "" : ""}`);
  console.log(`FAILED: ${failed}`);
  process.exitCode = 1;
} finally {
  // neutralise the fixture chain (audit rows stay — they are the evidence)
  for (const svc of [service, hotspotService, service2]) {
    const sessions = await db.radiusSession.findMany({ where: { serviceId: svc.id }, select: { id: true } });
    await db.radiusAccounting.deleteMany({ where: { sessionId: { in: sessions.map((s) => s.id) } } });
    await db.radiusSession.deleteMany({ where: { serviceId: svc.id } });
  }
  await db.subscription.delete({ where: { id: sub.id } }).catch(() => { });
  for (const svc of [service, hotspotService, service2]) {
    await db.service.delete({ where: { id: svc.id } }).catch(() => { });
  }
  await db.product.delete({ where: { id: product.id } }).catch(() => { });
  for (const acctId of [account.id, account2.id]) {
    await db.customerSession.deleteMany({ where: { portalUser: { customerAccountId: acctId } } });
    await db.customerPortalUser.deleteMany({ where: { customerAccountId: acctId } });
    await db.walletLedger.deleteMany({ where: { wallet: { customerAccountId: acctId } } });
    await db.wallet.deleteMany({ where: { customerAccountId: acctId } });
    await db.customerAccount.delete({ where: { id: acctId } }).catch(() => { });
  }
  await db.customer.delete({ where: { id: cust.id } }).catch(() => { });
  await db.customer.delete({ where: { id: cust2.id } }).catch(() => { });
  await db.$disconnect();
}
