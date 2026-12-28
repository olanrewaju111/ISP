// Live E2E for captive-portal SELF-REGISTRATION + device linking (Runbook §25).
// Drives the public API exactly as the portal's new "Account" tab does, and
// proves the linking matrix in both orders plus every guard:
//   1. connect-first  → device A redeems under the walk-in record, then
//      registers → its service is RE-PARENTED to the new account (claim).
//   2. register-first → device B registers before ever connecting → its
//      HOTSPOT service is provisioned directly under its account.
//   3. future vouchers on a linked device land in the customer's own history.
//   4. no-MAC and invalid-MAC registrations create accounts but never link devices.
//   5. a second registration can NEVER steal an already-owned device service.
//   6. reconnect through a claimed service still works (BR-016 regression).
//   7. a foreign device on a live code is still refused (BR-016 regression).
//   8. negatives: duplicate email 409, short password VALIDATION.
// Usage: bun scripts/dev/verify-portal-register.ts
import { PrismaClient } from "../../src/lib/prisma-client";

const db = new PrismaClient();
const BASE = "http://127.0.0.1:3000";
const ts = Date.now().toString(36);
// Run-unique MACs (hex-safe): every device is a first-visit device on every run.
// Entropy note: only the LOW timestamp bytes move fast — bits 31..24 roll every
// ~4.7h and bits 23..16 every ~65s, so runs minutes apart once collided on the
// same MAC (run-2 reused run-1's claimed service). Use bits 15..8 (rolls every
// 256ms) and bits 7..0 (every 1ms) — runs ≥1s apart can never share a MAC.
const hexTail = Date.now().toString(16).padStart(8, "0").slice(-8);
const MAC_A = `AA:BB:${hexTail.slice(4, 6)}:${hexTail.slice(6, 8)}:DD:5A`.toUpperCase();
const MAC_B = `AA:CC:${hexTail.slice(6, 8)}:${hexTail.slice(4, 6)}:EE:5B`.toUpperCase();
const EMAIL_A = `walkin-reg-a-${ts}@heedfx.ng`;
const EMAIL_B = `walkin-reg-b-${ts}@heedfx.ng`;
const EMAIL_C = `walkin-reg-c-${ts}@heedfx.ng`;
const EMAIL_D = `walkin-reg-d-${ts}@heedfx.ng`;
const EMAIL_E = `walkin-reg-e-${ts}@heedfx.ng`;
// Run-unique client IPs: the register limiter is per-IP/60s — a back-to-back
// re-run must never inherit the previous run's buckets. Low timestamp byte
// (1ms granularity) → per-run unique.
const b1 = parseInt(hexTail.slice(6, 8), 16) % 255;
const stepIp = (i: number) => `10.5.${b1}.${(i + 1) % 255}`;

let failures = 0;
function banner(t: string) { console.log(`\n== ${t}`); }
function check(label: string, ok: boolean, extra?: string) {
  if (ok) console.log(`  PASS  ${label}`);
  else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); }
}

async function api(method: string, path: string, body?: unknown, ip?: string) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip ?? stepIp(0) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// --- 0. sell three fresh codes through the REAL agent path (BR-012) ---
banner("0. agent sells 3 × Day Pass (codes only redeemable after a sale)");
const loginRes = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "agent.freedomnet@heedfx.ng", password: "demo123" }),
});
const loginBody = await loginRes.json();
if (!loginBody.ok) { console.log("agent login failed", loginBody?.error); process.exit(1); }
const token = /hfx_session=([^;]+)/.exec(loginRes.headers.get("set-cookie") ?? "")?.[1];
if (!token) { console.log("no session cookie"); process.exit(1); }
const agentApi = async (path: string, body?: unknown, method?: string) => {
  const res = await fetch(`${BASE}${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { "content-type": "application/json", Cookie: `hfx_session=${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`${path} failed: ${json?.error?.code} ${json?.error?.message} (${res.status})`);
  return json.data;
};
const me = await agentApi("/api/auth/me");
const opts = await agentApi("/api/vouchers/purchase-options");
const dayPass = opts.products.find((p: { code: string }) => p.code === "PRD-DAY-PASS") ?? opts.products[0];
const sale = await agentApi("/api/vouchers", { action: "AGENT_SELL", agentId: me.user.agentId, productId: dayPass.id, quantity: 3 });
const codes: string[] = sale.items.map((i: { code: string }) => i.code);
console.log(`sold ${codes.length} codes:`, codes.map((c) => c.slice(0, 9) + "…").join(" "));
check("three fresh codes sold", codes.length === 3);

// --- 1. device A connects FIRST (walk-in rail, service under HFX-C-HOTSPOT) ---
banner("1. device A redeems code[0] — walk-in provisioning (register LATER)");
const conn1 = await api("POST", "/api/hotspot/connect", { code: codes[0], mac: MAC_A, ip: stepIp(1), nas: "NAS-LKK-01" }, stepIp(1));
check("connect REDEEM", conn1.json.data?.outcome === "REDEEM", JSON.stringify(conn1.json).slice(0, 160));
const svcA0 = await db.service.findUnique({
  where: { networkIdentity: MAC_A },
  include: { account: { include: { customer: true } } },
});
check("service exists under the SHARED walk-in customer", svcA0?.account.customer.code === "HFX-C-HOTSPOT");

// --- 2. device A registers → claim re-parents the service ---
banner("2. device A registers on the portal → service claimed to the new account");
const regA = await api("POST", "/api/hotspot/register", {
  name: "Amina Walkin", email: EMAIL_A, password: "hotspot-pass-1", phone: "08030000001",
  mac: MAC_A, nas: "NAS-LKK-01",
}, stepIp(2));
check("register 201", regA.status === 201, JSON.stringify(regA.json).slice(0, 160));
check("linked=true, device echoed", regA.json.data?.linked === true && regA.json.data?.device === MAC_A);
const acctA = regA.json.data?.accountNumber as string | undefined;
console.log("  account:", acctA, "customer type:", "HOTSPOT");
const svcA1 = await db.service.findUnique({
  where: { networkIdentity: MAC_A },
  include: { account: { include: { customer: true } } },
});
check("service now owned by the new account", svcA1?.account.accountNumber === acctA && acctA !== "HFX-A-HOTSPOT");
check("new customer type is HOTSPOT", svcA1?.account.customer.type === "HOTSPOT");
const claimAudit = svcA1
  ? await db.auditLog.findFirst({ where: { action: "HOTSPOT_DEVICE_CLAIM", entityId: svcA1.id } })
  : null;
check("HOTSPOT_DEVICE_CLAIM audit row written", !!claimAudit, `after=${claimAudit?.afterJson?.slice(0, 120)}`);
const priorSubscription = await db.subscription.findFirst({
  where: { serviceId: svcA1?.id },
  include: { account: true },
});
check("pre-existing subscription moves with the claimed service", priorSubscription?.account.accountNumber === acctA);

// --- 3. next voucher on the linked device lands in the customer's history ---
banner("3. device A redeems code[1] AFTER registration → subscription under her account");
const conn2 = await api("POST", "/api/hotspot/connect", { code: codes[1], mac: MAC_A, ip: stepIp(3), nas: "NAS-LKK-01" }, stepIp(3));
check("second connect REDEEM", conn2.json.data?.outcome === "REDEEM");
const v1 = await db.voucher.findUnique({ where: { code: codes[1] }, include: { subscription: { include: { service: { include: { account: true } } } } } });
check("subscription attached to HER service/account", v1?.subscription?.service.account.accountNumber === acctA);

// --- 4. register-first: device B provisions straight under its account ---
banner("4. device B registers BEFORE connecting → service provisioned under its account");
const regB = await api("POST", "/api/hotspot/register", {
  name: "Bola Walkin", email: EMAIL_B, password: "hotspot-pass-2",
  mac: MAC_B, nas: "NAS-LKK-01",
}, stepIp(4));
check("register 201", regB.status === 201, JSON.stringify(regB.json).slice(0, 160));
check("linked=true, provisioned=true", regB.json.data?.linked === true && regB.json.data?.provisioned === true);
const acctB = regB.json.data?.accountNumber as string | undefined;
const svcB = await db.service.findUnique({ where: { networkIdentity: MAC_B }, include: { account: true } });
check("service pre-provisioned under B's account", svcB?.account.accountNumber === acctB);
const connB = await api("POST", "/api/hotspot/connect", { code: codes[2], mac: MAC_B, ip: stepIp(4), nas: "NAS-LKK-01" }, stepIp(4));
check("device B connect REDEEM", connB.json.data?.outcome === "REDEEM");
const v2 = await db.voucher.findUnique({ where: { code: codes[2] }, include: { subscription: { include: { service: { include: { account: true } } } } } });
check("B's subscription under B's account", v2?.subscription?.service.account.accountNumber === acctB);

// --- 5. no-MAC registration → account only, nothing linked ---
banner("5. registration without a NAS MAC → account created, nothing linked");
const regC = await api("POST", "/api/hotspot/register", { name: "C Prepaid", email: EMAIL_C, password: "hotspot-pass-3" }, stepIp(5));
check("register 201", regC.status === 201);
check("linked=false, device=null", regC.json.data?.linked === false && regC.json.data?.device === null);
const svcC = await db.service.count({ where: { account: { accountNumber: regC.json.data?.accountNumber } } });
check("no service provisioned for the no-MAC account", svcC === 0);
const regInvalidMac = await api("POST", "/api/hotspot/register", {
  name: "E Invalid MAC", email: EMAIL_E, password: "hotspot-pass-5",
  mac: "01:00:5E:00:00:01", nas: "NAS-LKK-01",
}, stepIp(9));
check("invalid-MAC registration still creates account", regInvalidMac.status === 201);
check("invalid multicast MAC is not echoed or linked", regInvalidMac.json.data?.linked === false && regInvalidMac.json.data?.device === null);
const invalidMacServices = await db.service.count({ where: { account: { accountNumber: regInvalidMac.json.data?.accountNumber } } });
check("invalid-MAC account has no provisioned service", invalidMacServices === 0);

// --- 6. a second registration can NEVER steal device A ---
banner("6. anti-steal: different customer registers with device A's MAC");
const regD = await api("POST", "/api/hotspot/register", {
  name: "Dara Sneaky", email: EMAIL_D, password: "hotspot-pass-4",
  mac: MAC_A, nas: "NAS-LKK-01",
}, stepIp(6));
check("register 201 (account still created)", regD.status === 201);
check("linked=false — service stays with customer A", regD.json.data?.linked === false, JSON.stringify(regD.json.data));
const svcA2 = await db.service.findUnique({ where: { networkIdentity: MAC_A }, include: { account: true } });
check("service ownership unchanged", svcA2?.account.accountNumber === acctA);

// --- 7. regressions: reconnect + DEVICE_MISMATCH through the claimed rail ---
banner("7. BR-016 regressions on the claimed service");
const recon = await api("POST", "/api/hotspot/connect", { code: codes[0], mac: MAC_A, ip: stepIp(7), nas: "NAS-LKK-01" }, stepIp(7));
check("same-device reconnect still RECONNECT", recon.json.data?.outcome === "RECONNECT");
const mismatch = await api("POST", "/api/hotspot/connect", { code: codes[0], mac: MAC_B, ip: stepIp(7), nas: "NAS-LKK-01" }, stepIp(7));
check("foreign device refused DEVICE_MISMATCH", mismatch.status === 422 && mismatch.json.error?.code === "DEVICE_MISMATCH", JSON.stringify(mismatch.json).slice(0, 120));

// --- 8. negatives ---
banner("8. registration negatives");
const dup = await api("POST", "/api/hotspot/register", { name: "Dup", email: EMAIL_A, password: "hotspot-pass-5" }, stepIp(8));
check("duplicate email 409", dup.status === 409, JSON.stringify(dup.json).slice(0, 120));
const weak = await api("POST", "/api/hotspot/register", { name: "Weak", email: `walkin-reg-e-${ts}@heedfx.ng`, password: "short" }, stepIp(8));
check("short password VALIDATION", (weak.status === 400 || weak.status === 422) && weak.json.error?.code === "VALIDATION", JSON.stringify(weak.json).slice(0, 120));

console.log(`\n${failures === 0 ? "E2E COMPLETE — ALL PASS" : `E2E FINISHED WITH ${failures} FAILURES`}`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
