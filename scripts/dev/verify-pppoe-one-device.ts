// §26 acceptance — BR-043 PPPoE one-device rule (RouterOS only-one style).
// Proves every leg of the rule live through the REAL RADIUS rail (lab UDP →
// FreeRADIUS → rlm_rest → /api/aaa/radius/authorize):
//   first use binds the CPE MAC (PPPOE_DEVICE_BOUND audit) → same device in a
//   different MAC dialect still matches → a second device is rejected on the
//   wire (PPPOE_DEVICE_MISMATCH audit) → a NAS that omits Calling-Station-Id
//   is tolerated without rebinding (BR-016 doctrine) → while a session is
//   demonstrably alive, the credentials cannot open a session on a DIFFERENT
//   known NAS (PPPOE_ONLY_ONE, RouterOS only-one) — same-NAS re-auths stay
//   allowed → a silent-drop zombie session (lost Stop) is reaped as STALE so
//   the rule never locks the customer out → accounting Stop still closes a
//   reaped row. The HTTP reject body stays generic (no PPPOE_* oracle).
//
// Prereq: bash scripts/dev/boot-portal-lab.sh   (app :3000 + FreeRADIUS :1812)
// Usage:  bun scripts/dev/verify-pppoe-one-device.ts
import { PrismaClient } from "../../src/lib/prisma-client";

const db = new PrismaClient();
const BASE = "http://127.0.0.1:3000";
const TS = Date.now().toString().slice(-8);
const USER = `br043.${TS}`;
const PASS = "br043-lab-pass";
const MAC_A = "AA-BB-CC-DD-EE-0A"; // the CPE that will own the credentials
const MAC_B = "AA-BB-CC-DD-EE-0B"; // the device that picked up the "stolen" paper
const LAB_NAS = "NAS-LKK-01"; // default NAS-Identifier of the lab client
const XFF = "203.0.113.42";

let failed = 0;
const t0 = Date.now();
function stamp(): string { return `[+${String(Math.round((Date.now() - t0) / 1000)).padStart(3, "0")}s]`; }
function check(label: string, cond: unknown, detail?: unknown): boolean {
  const ok = Boolean(cond);
  if (!ok) failed++;
  console.log(`${stamp()} ${ok ? "PASS" : "FAIL"}  ${label}${detail !== undefined && !ok ? ` — ${JSON.stringify(detail)}` : ""}`);
  return ok;
}

async function api(path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, res };
}

/** One real UDP round trip through the lab FreeRADIUS server (radius_lab_client.py). */
async function radLab(args: string[], env?: Record<string, string>): Promise<{ out: string; accept: boolean; reject: boolean; replied: boolean }> {
  const proc = Bun.spawn(["python3", "-u", "scripts/dev/radius_lab_client.py", ...args], {
    env: { ...process.env, ...(env ?? {}) },
    stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  await proc.exited;
  return { out: out + (err ? `\n[stderr] ${err}` : ""), accept: out.includes("Access-Accept"), reject: out.includes("Access-Reject"), replied: !out.includes("NO REPLY") };
}

async function recentAudit(action: string): Promise<{ afterJson: string | null } | null> {
  return db.auditLog.findFirst({
    where: { action, createdAt: { gte: new Date(Date.now() - 120_000) } },
    orderBy: { createdAt: "desc" },
    select: { afterJson: true },
  });
}

// ---------------------------------------------------------------- preflight
const pre = await api("/api/payments/config");
if (pre.status === 0 || pre.status >= 500) {
  console.log("app not reachable — run: bash scripts/dev/boot-portal-lab.sh");
  process.exit(1);
}

// ---------------------------------------------------------------- fixture
const cust = await db.customer.create({ data: { code: `HFX-C-B043${TS}`, name: "BR-043 device-rule bench", type: "RESIDENTIAL" } });
const account = await db.customerAccount.create({ data: { accountNumber: `HFX-A-B043${TS}`, customerId: cust.id, billingMode: "PREPAID" } });
await db.wallet.create({ data: { customerAccountId: account.id } });
const service = await db.service.create({
  data: {
    code: `HFX-S-B043${TS}`, customerAccountId: account.id, name: "BR-043 probe line",
    locationText: "LAB", type: "PPPOE", status: "ACTIVE",
    networkIdentity: USER, radiusSecret: PASS,
    // deliberately UNBOUND — the NAS-scope binding gate (NAS_MISMATCH) must
    // not shadow the BR-043 device/only-one legs under test
  },
});
const product = await db.product.create({ data: { code: `B043PRD-${TS}`, name: "BR-043 probe plan", category: "FIXED_DATA", retailPrice: 0, status: "ACTIVE", downloadKbps: 10240, uploadKbps: 5120, validityDays: 30 } });
const sub = await db.subscription.create({ data: { reference: `SUB-B043${TS}`, customerAccountId: account.id, productId: product.id, serviceId: service.id, status: "ACTIVE", activationTime: new Date(), expiryTime: new Date(Date.now() + 30 * 864e5), priceAtPurchase: 0, dataAllowanceMb: 10240, dataUsedMb: 0, autoRenew: false } });
// second, known NAS for the cross-NAS only-one leg (NAS-LKK-01 is the seeded lab device)
const nasB = await db.nASDevice.create({ data: { code: `BR043-NAS-B-${TS}`, name: "BR-043 decoy NAS", vendor: "OTHER", ipAddress: "192.0.2.143", site: "LAB", status: "ONLINE" } });
console.log(`== fixture ${service.code} user=${USER} (unbound service, ${LAB_NAS} + ${nasB.code})`);

try {
  // ------------------------------------------------ 0. RADIUS rail is alive
  const alive = await radLab(["auth", "nosuchuser.br043", "wrongpass"]);
  if (!alive.replied) {
    console.log(`${stamp()} FAIL  lab FreeRADIUS did not reply — run: bash scripts/dev/boot-portal-lab.sh`);
    failed++;
    throw new Error("RADIUS rail down");
  }
  check("lab RADIUS rail alive (unknown user → real Access-Reject over UDP)", alive.reject, alive.out);

  // ------------------------------------------------ 1. first use BINDS the CPE MAC
  const first = await radLab(["auth", USER, PASS, MAC_A]);
  const afterFirst = await db.service.findUnique({ where: { id: service.id }, select: { boundDeviceIdentity: true, boundDeviceAt: true } });
  const boundAudit = await recentAudit("PPPOE_DEVICE_BOUND");
  check("first authorize with Calling-Station-Id → Access-Accept and the CPE MAC is bound (BR-043)",
    first.accept && afterFirst?.boundDeviceIdentity === "AA:BB:CC:DD:EE:0A" && Boolean(afterFirst?.boundDeviceAt), { reply: first.out, row: afterFirst });
  check("the binding is audited with device + NAS (PPPOE_DEVICE_BOUND)",
    Boolean(boundAudit) && (boundAudit!.afterJson ?? "").includes("AA:BB:CC:DD:EE:0A"), boundAudit?.afterJson);

  // ------------------------------------------------ 2. same device, different dialect → MATCH
  const boundCountBefore = (await db.auditLog.count({ where: { action: "PPPOE_DEVICE_BOUND", createdAt: { gte: new Date(Date.now() - 120_000) } } }));
  const dialect = await radLab(["auth", USER, PASS, "aa:bb:cc:dd:ee:0a"]);
  const boundCountAfter = (await db.auditLog.count({ where: { action: "PPPOE_DEVICE_BOUND", createdAt: { gte: new Date(Date.now() - 120_000) } } }));
  check("same CPE in another MAC dialect → Access-Accept (MATCH), no re-bind",
    dialect.accept && boundCountAfter === boundCountBefore, { reply: dialect.out, audits: [boundCountBefore, boundCountAfter] });

  // ------------------------------------------------ 3. the second device loses on the wire
  const thief = await radLab(["auth", USER, PASS, MAC_B]);
  const mismatchAudit = await recentAudit("PPPOE_DEVICE_MISMATCH");
  check("DIFFERENT device with the correct password → Access-Reject (stolen credentials do not come up)",
    thief.reject, { reply: thief.out });
  check("the take-over attempt is audited with bound vs attempted device (PPPOE_DEVICE_MISMATCH)",
    Boolean(mismatchAudit) && (mismatchAudit!.afterJson ?? "").includes("AA:BB:CC:DD:EE:0A")
      && (mismatchAudit!.afterJson ?? "").includes("AA:BB:CC:DD:EE:0B"), mismatchAudit?.afterJson);
  const rowAfterThief = await db.service.findUnique({ where: { id: service.id }, select: { boundDeviceIdentity: true } });
  check("the binding is untouched by the rejected attempt",
    rowAfterThief?.boundDeviceIdentity === "AA:BB:CC:DD:EE:0A", rowAfterThief);

  // ------------------------------------------------ 4. REST reject body stays generic (anti-oracle)
  const secret = process.env.RADIUS_REST_SECRET ?? "";
  const rest = await api("/api/aaa/radius/authorize", {
    method: "POST", headers: { "Content-Type": "application/json", "X-RADIUS-SECRET": secret, "X-Forwarded-For": XFF },
    body: JSON.stringify({ userName: USER, password: PASS, nasIdentifier: LAB_NAS, callingStationId: MAC_B }),
  });
  check("REST reject body is generic — no PPPOE_* reason oracle on the wire (AX-44 doctrine)",
    rest.status === 401 && rest.body?.error === "REJECT" && !JSON.stringify(rest.body).includes("PPPOE_"), rest.body);

  // ------------------------------------------------ 5. a NAS that omits CSID is tolerated (BR-016 doctrine)
  const noCsid = await radLab(["auth", USER, PASS]);
  const rowAfterNoCsid = await db.service.findUnique({ where: { id: service.id }, select: { boundDeviceIdentity: true } });
  check("authorize WITHOUT Calling-Station-Id → Access-Accept, binding unchanged (a NAS that omits the attribute cannot be bound)",
    noCsid.accept && rowAfterNoCsid?.boundDeviceIdentity === "AA:BB:CC:DD:EE:0A", { reply: noCsid.out, row: rowAfterNoCsid });

  // ------------------------------------------------ 6. only-one: a live session blocks a second NAS
  // The platform keys sessions on Acct-Unique-Session-Id (FreeRADIUS-derived),
  // not the raw Acct-Session-Id the lab client pins — look sessions up by
  // username + reporting NAS instead.
  const labNas = await db.nASDevice.findUnique({ where: { code: LAB_NAS }, select: { id: true } });
  const sessionKey = `br043-sess-${TS}`;
  await radLab(["acct", USER, "start"], { RADIUS_LAB_SESSION: sessionKey });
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

  const sameNas = await radLab(["auth", USER, PASS, MAC_A]);
  check("re-auth while the session is alive on the SAME NAS → Access-Accept (the NAS that owns the wire is authoritative)",
    sameNas.accept, { reply: sameNas.out });

  const roam = await radLab(["auth", USER, PASS, MAC_A], { RADIUS_LAB_NAS: nasB.code });
  const onlyOneAudit = await recentAudit("PPPOE_ONLY_ONE");
  check("the same credentials on a DIFFERENT known NAS while a session is live → Access-Reject (RouterOS only-one)",
    roam.reject, { reply: roam.out });
  check("the roaming attempt is audited with the live NAS vs attempted NAS (PPPOE_ONLY_ONE)",
    Boolean(onlyOneAudit) && (onlyOneAudit!.afterJson ?? "").includes(LAB_NAS) && (onlyOneAudit!.afterJson ?? "").includes(nasB.code), onlyOneAudit?.afterJson);

  // ------------------------------------------------ 7. silent-drop zombie is reaped — never a lockout
  const zombie = await db.radiusSession.findFirst({
    where: { username: USER, nasDeviceId: labNas!.id },
    orderBy: { startedAt: "desc" }, select: { id: true },
  });
  await db.radiusSession.update({
    where: { id: zombie!.id },
    data: { startedAt: new Date(Date.now() - 40 * 60_000), lastUpdateAt: new Date(Date.now() - 30 * 60_000) },
  });
  const heal = await radLab(["auth", USER, PASS, MAC_A]);
  const reaped = await db.radiusSession.findUnique({ where: { id: zombie!.id }, select: { status: true } });
  check("a session silent past the freshness window (2× interim, ≥10 min) is reaped STALE and the customer reconnects",
    heal.accept && reaped?.status === "STALE", { reply: heal.out, row: reaped });

  // ------------------------------------------------ 8. accounting Stop still closes a reaped row
  await radLab(["acct", USER, "stop"], { RADIUS_LAB_SESSION: sessionKey });
  let stopped: { status: string } | null = null;
  for (let i = 0; i < 30; i++) {
    stopped = await db.radiusSession.findUnique({ where: { id: zombie!.id }, select: { status: true } });
    if (stopped?.status === "STOPPED") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  check("acct Stop closes the reaped row cleanly (STALE → STOPPED, no anomaly escalation)",
    stopped?.status === "STOPPED", stopped);

  console.log(`\n${stamp()} == summary ==\nservice ${service.code} user ${USER}\nbinding ${MAC_A} → foreign MAC rejected → cross-NAS only-one rejected → zombie reaped\nFAILED: ${failed}`);
  process.exitCode = failed ? 1 : 0;
} catch (err) {
  failed++;
  console.error(`${stamp()} CRASH — ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n${err instanceof Error ? err.stack ?? "" : ""}`);
  console.log(`FAILED: ${failed}`);
  process.exitCode = 1;
} finally {
  // neutralise the fixture chain (audit rows stay — they are the evidence)
  const sessions = await db.radiusSession.findMany({ where: { serviceId: service.id }, select: { id: true } });
  await db.radiusAccounting.deleteMany({ where: { sessionId: { in: sessions.map((s) => s.id) } } });
  await db.radiusSession.deleteMany({ where: { serviceId: service.id } });
  await db.subscription.delete({ where: { id: sub.id } }).catch(() => { });
  await db.service.delete({ where: { id: service.id } }).catch(() => { });
  await db.product.delete({ where: { id: product.id } }).catch(() => { });
  await db.walletLedger.deleteMany({ where: { wallet: { customerAccountId: account.id } } });
  await db.wallet.deleteMany({ where: { customerAccountId: account.id } });
  await db.customerAccount.delete({ where: { id: account.id } }).catch(() => { });
  await db.customer.delete({ where: { id: cust.id } }).catch(() => { });
  await db.nASDevice.delete({ where: { id: nasB.id } }).catch(() => { });
  await db.$disconnect();
}
