// Live E2E for the FULL walk-in journey (Runbook §25 closure): hotspot
// self-registration → linked device redeems a plan → sign in at the customer
// portal → see the HOTSPOT service, wallet and usage as HER OWN → verify the
// contact code at the portal (the promise the hotspot success panel makes).
// Usage: bun scripts/dev/verify-register-to-portal.ts
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const BASE = "http://127.0.0.1:3000";
// Run-unique entropy — see verify-portal-register.ts: only LOW timestamp bytes
// move fast; high bytes roll every 65s/4.7h and once collided across runs.
const hexTail = Date.now().toString(16).padStart(8, "0").slice(-8);
const ts = Date.now().toString(36);
const MAC_A = `AA:BB:${hexTail.slice(4, 6)}:${hexTail.slice(6, 8)}:DD:7A`.toUpperCase();
const b1 = parseInt(hexTail.slice(6, 8), 16) % 255;
const stepIp = (i: number) => `10.7.${b1}.${(i + 1) % 255}`;
const EMAIL = `journey-${ts}@heedfx.ng`;
const PASSWORD = "journey-pass-1";

let failures = 0;
function banner(t: string) { console.log(`\n== ${t}`); }
function check(label: string, ok: boolean, extra?: string) {
  if (ok) console.log(`  PASS  ${label}`);
  else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); }
}

async function api(method: string, path: string, body?: unknown, ip?: string, token?: string) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip ?? stepIp(0),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// --- 0. agent sells one fresh code (BR-012: the REAL retail path) ---
banner("0. agent sells 1 × Day Pass");
const loginRes = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "agent.freedomnet@heedfx.ng", password: "demo123" }),
});
const loginBody = await loginRes.json();
if (!loginBody.ok) { console.log("agent login failed", loginBody?.error); process.exit(1); }
const agentToken = /hfx_session=([^;]+)/.exec(loginRes.headers.get("set-cookie") ?? "")?.[1];
if (!agentToken) { console.log("no staff session cookie"); process.exit(1); }
const agentApi = async (path: string, body?: unknown) => {
  const res = await fetch(`${BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", Cookie: `hfx_session=${agentToken}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`${path} failed: ${json?.error?.code} ${json?.error?.message}`);
  return json.data;
};
const me = await agentApi("/api/auth/me");
const opts = await agentApi("/api/vouchers/purchase-options");
const dayPass = opts.products.find((p: { code: string }) => p.code === "PRD-DAY-PASS") ?? opts.products[0];
const sale = await agentApi("/api/vouchers", { action: "AGENT_SELL", agentId: me.user.agentId, productId: dayPass.id, quantity: 1 });
const code: string = sale.items[0].code;
check("code sold", !!code);

// --- 1. register at the HOTSPOT portal (device links to the new account) ---
banner("1. device A registers on the hotspot portal");
const reg = await api("POST", "/api/hotspot/register", {
  name: "Ngozi Journey", email: EMAIL, password: PASSWORD, phone: "08034445566",
  mac: MAC_A, nas: "NAS-LKK-01",
}, stepIp(1));
check("register 201", reg.status === 201, JSON.stringify(reg.json).slice(0, 160));
check("device linked", reg.json.data?.linked === true && reg.json.data?.device === MAC_A);
const acct = reg.json.data?.accountNumber as string | undefined;
const devCode = reg.json.data?.devVerificationCode as string | undefined;
check("account + dev verification code present", !!acct && /^\d{6}$/.test(devCode ?? ""));

// --- 2. redeem a plan on the linked device (lands under HER account) ---
banner("2. device A redeems the plan");
const conn = await api("POST", "/api/hotspot/connect", { code, mac: MAC_A, ip: stepIp(2), nas: "NAS-LKK-01" }, stepIp(2));
check("connect REDEEM", conn.json.data?.outcome === "REDEEM");

// --- 3. sign in at the CUSTOMER PORTAL with the same credentials ---
banner("3. sign in at /portal (same /api/mobile/* rail as the app)");
const portalLogin = await api("POST", "/api/mobile/auth/login", { email: EMAIL, password: PASSWORD, deviceLabel: "Heedfx web portal" }, stepIp(3));
check("portal login 200", portalLogin.status === 200, JSON.stringify(portalLogin.json).slice(0, 120));
const token = portalLogin.json.data?.token as string | undefined;

banner("4. home aggregate: HER service, HER plan, wallet — unverified contact");
const home1 = await api("GET", "/api/mobile/home", undefined, stepIp(4), token);
const cust = home1.json.data?.customer;
const services: { name: string; activeSubscription: { product: string } | null }[] = home1.json.data?.services ?? [];
check("home 200", home1.status === 200);
check("greeting uses her name", cust?.name === "Ngozi Journey");
check("contact NOT verified yet", cust?.contactVerified === false);
check("HOTSPOT service listed as her own", services.some((s) => s.name === `Hotspot device ${MAC_A}`), JSON.stringify(services.map((s) => s.name)));
check("active plan visible (Day Pass under her account)", services.some((s) => s.activeSubscription?.product === dayPass.name));
check("wallet provisioned", home1.json.data?.wallet?.status === "ACTIVE");
check("usage total present", typeof home1.json.data?.usageTotalMb === "number");

// --- 5. verify the contact at the portal ---
banner("5. wrong code refused, then the real code verifies");
const wrong = await api("POST", "/api/mobile/auth/verify", { email: EMAIL, code: "000000" }, stepIp(5));
check("wrong code rejected", wrong.status !== 200, JSON.stringify(wrong.json).slice(0, 100));
const verify = await api("POST", "/api/mobile/auth/verify", { email: EMAIL, code: devCode }, stepIp(5));
check("verify 200", verify.status === 200 && verify.json.data?.verified === true, JSON.stringify(verify.json).slice(0, 100));
const home2 = await api("GET", "/api/mobile/home", undefined, stepIp(6), token);
check("contact NOW verified on the home aggregate", home2.json.data?.customer?.contactVerified === true);
const custRow = await db.customer.findFirst({ where: { email: EMAIL }, select: { verifiedEmail: true, verifiedPhone: true } });
check("customer row roll-up (verifiedEmail + verifiedPhone)", custRow?.verifiedEmail === true && custRow?.verifiedPhone === true);

console.log(`\n${failures === 0 ? "JOURNEY COMPLETE — ALL PASS" : `JOURNEY FINISHED WITH ${failures} FAILURES`}`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
