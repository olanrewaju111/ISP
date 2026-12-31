// Live E2E for the FULL walk-in journey (Runbook §25 closure): hotspot
// self-registration → linked device redeems a plan → sign in at the customer
// portal → see the HOTSPOT service, wallet and usage as HER OWN → verify the
// contact code at the portal (the promise the hotspot success panel makes).
// Usage: bun scripts/dev/verify-register-to-portal.ts
import { PrismaClient } from "../../src/lib/prisma-client";
import { disconnectHotspotCredentialSessions } from "../../src/lib/hotspot-recovery";
import { staffFundingIdempotencyKey } from "../../src/lib/staff-funding-idempotency";
if (process.env.NODE_ENV === "production") {
  throw new Error("Register-to-portal integration verification creates test customers and must never run in production");
}

const db = new PrismaClient();
const BASE = "http://localhost:3000";
// Run-unique entropy — see verify-portal-register.ts: only LOW timestamp bytes
// move fast; high bytes roll every 65s/4.7h and once collided across runs.
const hexTail = Date.now().toString(16).padStart(8, "0").slice(-8);
const ts = Date.now().toString(36);
const MAC_A = `AA:BB:${hexTail.slice(4, 6)}:${hexTail.slice(6, 8)}:DD:7A`.toUpperCase();
const b1 = parseInt(hexTail.slice(6, 8), 16) % 255;
const stepIp = (i: number) => `10.7.${b1}.${(i + 1) % 255}`;
const EMAIL = `journey-${ts}@heedfx.ng`;
const PASSWORD = "journey-pass-1";
let portalVoucherId = "";
let portalForeignVoucherId = "";
let portalVoucherBatchId = "";
let portalVoucherSubscriptionId = "";
let portalForeignCustomerId = "";
let portalForeignAccountId = "";
let portalForeignServiceId = "";

let failures = 0;
function banner(t: string) { console.log(`\n== ${t}`); }
function check(label: string, ok: boolean, extra?: string) {
  if (ok) console.log(`  PASS  ${label}`);
  else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); }
}

async function api(method: string, path: string, body?: unknown, ip?: string, token?: string, cookie?: string) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip ?? stepIp(0),
      "x-real-ip": ip ?? stepIp(0),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { cookie: `mwc_hotspot_reconnect=${cookie}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, headers: res.headers };
}

// --- 0. agent sells one fresh code (BR-012: the REAL retail path) ---
banner("0. agent sells 1 × Day Pass");
const loginRes = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "agent.freedomnet@heedfx.ng", password: process.env.HFX_DEMO_SEED_PASSWORD ?? "demo123" }),
});
const loginBody = await loginRes.json();
if (!loginBody.ok) { console.log("agent login failed", loginBody?.error); process.exit(1); }
const agentToken = /hfx_session=([^;]+)/.exec(loginRes.headers.get("set-cookie") ?? "")?.[1];
if (!agentToken) { console.log("no staff session cookie"); process.exit(1); }
const agentApi = async (path: string, body?: unknown) => {
  const res = await fetch(`${BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", Cookie: `hfx_session=${agentToken}`, ...(body ? { origin: BASE } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`${path} failed: ${json?.error?.code} ${json?.error?.message}`);
  return json.data;
};
const me = await agentApi("/api/auth/me");
if (me.user?.role !== "AGENT" || !me.user?.agentId) {
  throw new Error(`Retail-sale fixture authenticated as unexpected identity: role=${String(me.user?.role)}, agentIdPresent=${!!me.user?.agentId}, permissions=${JSON.stringify(me.user?.permissions ?? [])}`);
}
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
const portalCookie = /mwc_hotspot_reconnect=([^;]+)/.exec(conn.headers.get("set-cookie") ?? "")?.[1] ?? "";
check("voucher connect issues a device-bound HttpOnly portal cookie",
  !!portalCookie && /httponly/i.test(conn.headers.get("set-cookie") ?? "")
    && /samesite=lax/i.test(conn.headers.get("set-cookie") ?? "")
    && /max-age=\d+/i.test(conn.headers.get("set-cookie") ?? "")
    && conn.json.data?.portalAccessAvailable === true
    && !JSON.stringify(conn.json).includes(portalCookie));
const initialCookieHandback = await api("POST", "/api/hotspot/mikrotik/reconnect", {
  mac: MAC_A, nas: "NAS-LKK-01", dst: "https://example.com/",
  chapIdHex: "01", chapChallengeHex: "00112233445566778899aabbccddeeff",
}, stepIp(2), undefined, portalCookie);
check("initial voucher cookie can automatically hand back a RouterOS CHAP reconnect",
  initialCookieHandback.status === 200
    && /^HFXD-[A-F0-9]{32}$/.test(initialCookieHandback.json.data?.username ?? "")
    && /^[a-f0-9]{32}$/i.test(initialCookieHandback.json.data?.password ?? "")
    && !JSON.stringify(initialCookieHandback.json).includes(portalCookie));
const missingCookieHandback = await api("POST", "/api/hotspot/mikrotik/reconnect", {
  mac: MAC_A, nas: "NAS-LKK-01", chapIdHex: "01",
  chapChallengeHex: "00112233445566778899aabbccddeeff",
}, stepIp(2));
check("first-time visitor without a reconnect cookie is safely directed to voucher login",
  missingCookieHandback.status === 401);

const nasAddress = await db.nASDevice.findUnique({ where: { code: "NAS-LKK-01" }, select: { ipAddress: true } });
const reconnectByNasAddress = await api("POST", "/api/hotspot/connect", {
  code, mac: MAC_A, ip: stepIp(2), nas: nasAddress?.ipAddress,
}, stepIp(2));
check("voucher reconnect accepts the registered NAS IP as well as its NAS-Identifier",
  reconnectByNasAddress.json.data?.outcome === "RECONNECT"
    && reconnectByNasAddress.json.data?.portalAccessAvailable === true);
const hotspotAccountPath = `/api/hotspot/account?mac=${encodeURIComponent(MAC_A)}&nas=NAS-LKK-01`;
const anonymousHotspotView = await api("GET", hotspotAccountPath, undefined, stepIp(2));
check("hotspot account endpoint returns no subscriber data without the HttpOnly credential",
  anonymousHotspotView.status === 200 && anonymousHotspotView.json.data?.authenticated === false
    && anonymousHotspotView.json.data?.subscription === undefined);
const forgedPortalCookie = portalCookie
  ? `${portalCookie.slice(0, -1)}${portalCookie.endsWith("A") ? "B" : "A"}`
  : "invalid-reconnect-cookie";
const forgedHotspotView = await api("GET", hotspotAccountPath, undefined, stepIp(2), undefined, forgedPortalCookie);
check("a forged reconnect-cookie secret cannot read hotspot account data",
  forgedHotspotView.json.data?.authenticated === false && forgedHotspotView.json.data?.subscription === undefined);
const crossSiteHotspotView = await fetch(`${BASE}${hotspotAccountPath}`, {
  headers: {
    cookie: `mwc_hotspot_reconnect=${portalCookie}`,
    origin: "https://attacker.example",
    "sec-fetch-site": "cross-site",
    "x-forwarded-for": stepIp(2),
  },
});
const crossSiteBody = await crossSiteHotspotView.json().catch(() => ({}));
check("cross-site GET cannot read the private hotspot account projection",
  crossSiteHotspotView.status === 200 && crossSiteBody.data?.authenticated === false
    && crossSiteBody.data?.subscription === undefined);
const hotspotView = await api("GET", hotspotAccountPath, undefined, stepIp(2), undefined, portalCookie);
check("a valid cookie cannot expose subscriber data before a successful RADIUS accounting session",
  hotspotView.status === 200 && hotspotView.json.data?.authenticated === false
    && hotspotView.json.data?.pendingAccounting === true
    && hotspotView.json.data?.subscription === undefined);
const hotspotHistory = await api("GET", `${hotspotAccountPath}&history=1`, undefined, stepIp(2), undefined, portalCookie);
check("usage history also remains hidden until NAS accounting proves a successful login",
  hotspotHistory.json.data?.authenticated === false && hotspotHistory.json.data?.dailyUsage === undefined);
const wrongDeviceView = await api("GET",
  `/api/hotspot/account?mac=AA:BB:CC:DD:EE:FF&nas=NAS-LKK-01`,
  undefined, stepIp(2), undefined, portalCookie);
check("hotspot portal cookie cannot read another device's subscription", wrongDeviceView.json.data?.authenticated === false);
const wrongNasView = await api("GET",
  `/api/hotspot/account?mac=${encodeURIComponent(MAC_A)}&nas=NAS-NOT-REGISTERED`,
  undefined, stepIp(2), undefined, portalCookie);
check("hotspot portal cookie cannot be replayed against a different NAS", wrongNasView.json.data?.authenticated === false);
const nasBoundService = await db.service.findUnique({ where: { networkIdentity: MAC_A }, select: { nasDeviceId: true } });
const registeredNas = await db.nASDevice.findUnique({ where: { code: "NAS-LKK-01" }, select: { id: true } });
check("new hotspot service is bound to the serving registered NAS", !!nasBoundService?.nasDeviceId && nasBoundService.nasDeviceId === registeredNas?.id);
const invalidNasConnect = await api("POST", "/api/hotspot/connect", {
  code, mac: MAC_A, ip: stepIp(2), nas: "NAS-NOT-REGISTERED",
}, stepIp(2));
check("voucher reconnection requires its registered NAS", invalidNasConnect.status === 422);

// --- 3. sign in at the CUSTOMER PORTAL with the same credentials ---
banner("3. sign in at /portal (same /api/mobile/* rail as the app)");
const portalLogin = await api("POST", "/api/mobile/auth/login", { email: EMAIL, password: PASSWORD, deviceLabel: "Heedfx web portal" }, stepIp(3));
check("portal login 200", portalLogin.status === 200, JSON.stringify(portalLogin.json).slice(0, 120));
const token = portalLogin.json.data?.token as string | undefined;

banner("4. home aggregate: HER service, HER plan, wallet — unverified contact");
const home1 = await api("GET", "/api/mobile/home", undefined, stepIp(4), token);
const cust = home1.json.data?.customer;
const services: { id: string; name: string; hotspotReconnect?: { serviceId: string } | null; activeSubscription: { product: string } | null }[] = home1.json.data?.services ?? [];
check("home 200", home1.status === 200);
check("greeting uses her name", cust?.name === "Ngozi Journey");
check("contact NOT verified yet", cust?.contactVerified === false);
check("HOTSPOT service listed as her own", services.some((s) => s.name === `Hotspot device ${MAC_A}`), JSON.stringify(services.map((s) => s.name)));
check("active plan visible (Day Pass under her account)", services.some((s) => s.activeSubscription?.product === dayPass.name));
const homeActiveSub = services.find((s) => s.activeSubscription?.product === dayPass.name)?.activeSubscription as { remainingMb?: number | null; usedMb?: number } | undefined;
check("portal home includes current data balance and usage totals", typeof homeActiveSub?.usedMb === "number" && homeActiveSub?.remainingMb !== undefined);
check("wallet provisioned", home1.json.data?.wallet?.status === "ACTIVE");
check("usage total present", typeof home1.json.data?.usageTotalMb === "number");
check("home GET does not mint a shared reconnect cookie", !/mwc_hotspot_reconnect=/.test(home1.headers.get("set-cookie") ?? ""));

// --- 4b. browser-cookie portal session and voucher redemption ---
banner("4b. browser-cookie session, same-origin voucher redemption and isolation");
{
  const account = await db.customerAccount.findUnique({ where: { accountNumber: acct! } });
  const service = await db.service.findUnique({
    where: { networkIdentity: MAC_A },
    select: { id: true, status: true, customerAccountId: true },
  });
  if (!account || !service || service.customerAccountId !== account.id || service.status !== "ACTIVE") {
    check("voucher redemption fixture has an active service owned by the portal account", false);
  } else {
    const browserOrigin = new URL(BASE).origin;
    const browserHost = new URL(BASE).host;
    const browserLogin = await fetch(`${BASE}/api/portal/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: browserOrigin,
        host: browserHost,
        "x-forwarded-host": browserHost,
        "x-forwarded-proto": new URL(BASE).protocol.slice(0, -1),
        "x-real-ip": stepIp(26),
      },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    const browserLoginBody = await browserLogin.json().catch(() => ({}));
    const browserSetCookie = browserLogin.headers.get("set-cookie") ?? "";
    const browserSession = /hfx_customer_session=([^;]+)/.exec(browserSetCookie)?.[1] ?? "";
    check("browser portal login returns 200 and an HttpOnly customer session cookie",
      browserLogin.status === 200 && browserLoginBody.ok === true
        && !!browserSession && /httponly/i.test(browserSetCookie),
      `HTTP ${browserLogin.status}; cookie=${!!browserSession}; HttpOnly=${/httponly/i.test(browserSetCookie)}`);

    if (browserSession) {
      const voucherEntropy = `${ts}${hexTail}`.toUpperCase().replace(/[^A-Z0-9]/g, "").padStart(12, "A").slice(-12);
      const voucherCode = `HFXV-${voucherEntropy.slice(0, 4)}-${voucherEntropy.slice(4, 8)}-${voucherEntropy.slice(8, 12)}`;
      const foreignCustomer = await db.customer.create({
        data: { code: `HFX-C-VCH-${ts}`, name: "Portal voucher isolation fixture", type: "RESIDENTIAL" },
      });
      portalForeignCustomerId = foreignCustomer.id;
      const foreignAccount = await db.customerAccount.create({
        data: { accountNumber: `HFX-A-VCH-${ts}`, customerId: foreignCustomer.id },
      });
      portalForeignAccountId = foreignAccount.id;
      const foreignService = await db.service.create({
        data: {
          code: `HFX-S-VCH-${ts}`,
          customerAccountId: foreignAccount.id,
          type: "PPPOE",
          name: "Foreign voucher isolation service",
          locationText: "CI fixture",
          networkIdentity: `portal-voucher-foreign-${ts}`,
          status: "ACTIVE",
        },
      });
      portalForeignServiceId = foreignService.id;
      const foreignVoucherEntropy = `${voucherEntropy.slice(0, 11)}${voucherEntropy[11] === "Z" ? "Y" : "Z"}`;
      const foreignVoucherCode = `HFXV-${foreignVoucherEntropy.slice(0, 4)}-${foreignVoucherEntropy.slice(4, 8)}-${foreignVoucherEntropy.slice(8, 12)}`;
      const batch = await db.voucherBatch.create({
        data: {
          batchCode: `VB-CI-PORTAL-${ts}`,
          productId: dayPass.id,
          quantity: 2,
          note: "Disposable customer portal release-gate vouchers",
          createdBy: "CI_PORTAL_RELEASE_GATE",
        },
      });
      portalVoucherBatchId = batch.id;
      const voucher = await db.voucher.create({
        data: {
          code: voucherCode,
          batchId: batch.id,
          productId: dayPass.id,
          status: "SOLD",
          soldAt: new Date(),
          soldToAccount: account.id,
          wholesaleCost: Math.round(dayPass.wholesaleNaira * 100),
          retailPrice: Math.round(dayPass.retailNaira * 100),
        },
      });
      portalVoucherId = voucher.id;
      const foreignVoucher = await db.voucher.create({
        data: {
          code: foreignVoucherCode,
          batchId: batch.id,
          productId: dayPass.id,
          status: "SOLD",
          soldAt: new Date(),
          soldToAccount: foreignAccount.id,
          wholesaleCost: Math.round(dayPass.wholesaleNaira * 100),
          retailPrice: Math.round(dayPass.retailNaira * 100),
        },
      });
      portalForeignVoucherId = foreignVoucher.id;
      const cookieHeaders = {
        "content-type": "application/json",
        cookie: `hfx_customer_session=${browserSession}`,
        origin: browserOrigin,
        host: browserHost,
        "x-forwarded-host": browserHost,
        "x-forwarded-proto": new URL(BASE).protocol.slice(0, -1),
        "x-real-ip": stepIp(27),
      };
      const missingOrigin = await fetch(`${BASE}/api/mobile/vouchers/redeem`, {
        method: "POST",
        headers: { ...cookieHeaders, origin: "" },
        body: JSON.stringify({ code: voucherCode, serviceId: service.id }),
      });
      check("cookie-authenticated voucher mutation rejects a missing browser Origin", missingOrigin.status === 403, `HTTP ${missingOrigin.status}`);
      const crossOrigin = await fetch(`${BASE}/api/mobile/vouchers/redeem`, {
        method: "POST",
        headers: { ...cookieHeaders, origin: "https://attacker.example", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ code: voucherCode, serviceId: service.id }),
      });
      check("cookie-authenticated voucher mutation rejects a cross-origin request", crossOrigin.status === 403, `HTTP ${crossOrigin.status}`);
      const foreignServiceAttempt = await fetch(`${BASE}/api/mobile/vouchers/redeem`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({ code: voucherCode, serviceId: foreignService.id }),
      });
      check("customer cannot redeem a voucher onto another customer's service",
        foreignServiceAttempt.status === 404, `HTTP ${foreignServiceAttempt.status}`);
      const foreignVoucherAttempt = await fetch(`${BASE}/api/mobile/vouchers/redeem`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({ code: foreignVoucherCode, serviceId: service.id }),
      });
      check("customer cannot redeem a voucher sold to another account",
        foreignVoucherAttempt.status === 403, `HTTP ${foreignVoucherAttempt.status}`);
      const redeem = await fetch(`${BASE}/api/mobile/vouchers/redeem`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({ code: voucherCode, serviceId: service.id }),
      });
      const redeemBody = await redeem.json().catch(() => ({}));
      portalVoucherSubscriptionId = redeemBody.data?.subscription?.id ?? "";
      const redeemedRow = await db.voucher.findUnique({ where: { id: voucher.id }, select: { status: true, soldToAccount: true } });
      check("same-origin browser session successfully redeems its own voucher onto its own service",
        redeem.status === 201 && redeemBody.ok === true
          && redeemBody.data?.service?.id === service.id
          && redeemBody.data?.subscription?.product === dayPass.name
          && redeemedRow?.status === "REDEEMED"
          && redeemedRow.soldToAccount === account.id,
        `HTTP ${redeem.status}; voucher=${redeemedRow?.status}; serviceMatch=${redeemBody.data?.service?.id === service.id}`);
      const replay = await fetch(`${BASE}/api/mobile/vouchers/redeem`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({ code: voucherCode, serviceId: service.id }),
      });
      check("voucher replay is rejected and does not create another subscription",
        replay.status === 409 && await db.subscription.count({ where: { voucherId: voucher.id } }) === 1,
        `HTTP ${replay.status}`);
      const logout = await fetch(`${BASE}/api/mobile/auth/logout`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({}),
      });
      const afterLogout = await fetch(`${BASE}/api/mobile/home`, {
        headers: { cookie: `hfx_customer_session=${browserSession}` },
      });
      check("customer logout revokes the browser session before protected access is denied",
        logout.status === 200 && afterLogout.status === 401,
        `logout=${logout.status}; protected-home=${afterLogout.status}`);
    }
  }
}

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


// --- 6. lost-voucher recovery: verified contact → single-use OTP → credential ---
banner("6. lost-voucher recovery and reconnect credential lifecycle");
const accountRow = await db.customerAccount.findUnique({ where: { accountNumber: acct! } });
const activeSub = await db.subscription.findFirst({
  where: { customerAccountId: accountRow!.id, source: "VOUCHER", status: "ACTIVE" },
  orderBy: { createdAt: "desc" },
});
check("active voucher subscription reference available", !!activeSub?.reference);
const unknownRecovery = await api("POST", "/api/hotspot/recovery/request", {
  email: "not-the-account@example.invalid", subscriptionReference: activeSub!.reference,
}, stepIp(7));
check("recovery request does not disclose account eligibility", unknownRecovery.status === 202 && unknownRecovery.json.data?.accepted === true && unknownRecovery.json.data?.message === "If the account and active hotspot subscription match, use any current verification code sent to its verified contact. If no code is available, request another after the current code expires.");
const recoveryRequest = await api("POST", "/api/hotspot/recovery/request", {
  email: EMAIL, subscriptionReference: activeSub!.reference,
}, stepIp(7));
check("recovery request returns generic accepted response", recoveryRequest.status === 202 && recoveryRequest.json.data?.accepted === true);
let recoveryCode = recoveryRequest.json.data?.devVerificationCode as string | undefined;
check("development OTP echo is six digits", /^\d{6}$/.test(recoveryCode ?? ""));
const storedChallenge = await db.hotspotRecoveryChallenge.findFirst({
  where: { subscriptionId: activeSub!.id }, orderBy: { createdAt: "desc" },
});
check("recovery OTP is HMAC-digested at rest", !!storedChallenge && /^[a-f0-9]{64}$/.test(storedChallenge.codeDigest) && storedChallenge.codeDigest !== recoveryCode);

await db.hotspotRecoveryChallenge.update({
  where: { subscriptionId: activeSub!.id },
  data: { attempts: 5 },
});
const exhaustedAttempt = await fetch(`${BASE}/api/hotspot/recovery/verify`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-forwarded-for": stepIp(8) },
  body: JSON.stringify({
    email: EMAIL, subscriptionReference: activeSub!.reference, code: recoveryCode,
    mac: MAC_A, nas: "NAS-LKK-01", ip: stepIp(8),
  }),
});
check("challenge refuses verification after five failed attempts", exhaustedAttempt.status === 400);
const replayRequest = await api("POST", "/api/hotspot/recovery/request", {
  email: EMAIL, subscriptionReference: activeSub!.reference,
}, stepIp(8));
recoveryCode = replayRequest.json.data?.devVerificationCode as string | undefined;
check("reissuing recovery resets a fresh challenge", replayRequest.status === 202 && /^\d{6}$/.test(recoveryCode ?? ""));

const verifyRecovery = async () => fetch(`${BASE}/api/hotspot/recovery/verify`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-forwarded-for": stepIp(8) },
  body: JSON.stringify({
    email: EMAIL, subscriptionReference: activeSub!.reference, code: recoveryCode,
    mac: MAC_A, nas: "NAS-LKK-01", ip: stepIp(8),
  }),
});
const concurrentRecovery = await Promise.all([verifyRecovery(), verifyRecovery()]);
const successfulRecovery = concurrentRecovery.find((r) => r.status === 200);
check("OTP is single-use under concurrent replay", concurrentRecovery.filter((r) => r.status === 200).length === 1 && concurrentRecovery.filter((r) => r.status !== 200).length === 1);
let reconnectCookie = "";
if (successfulRecovery) reconnectCookie = /mwc_hotspot_reconnect=([^;]+)/.exec(successfulRecovery.headers.get("set-cookie") ?? "")?.[1] ?? "";
check("reconnect cookie is issued HttpOnly", !!reconnectCookie && /httponly/i.test(successfulRecovery?.headers.get("set-cookie") ?? ""));
const rotatedOldPortalView = await api("GET", hotspotAccountPath, undefined, stepIp(8), undefined, portalCookie);
check("recovery rotation revokes the initial voucher-connect portal cookie",
  rotatedOldPortalView.json.data?.authenticated === false && rotatedOldPortalView.json.data?.subscription === undefined);
const [reconnectUsername, reconnectSecret] = reconnectCookie.split(".");
const storedCredential = reconnectUsername
  ? await db.hotspotReconnectCredential.findUnique({ where: { username: reconnectUsername } })
  : null;
check("reconnect secret is not stored in plaintext", !!storedCredential && storedCredential.secretDigest !== reconnectSecret && !storedCredential.secretCiphertext.includes(reconnectSecret));
check("credential is bound to the redeemed device and NAS", storedCredential?.deviceMac === MAC_A && !!storedCredential.nasDeviceId);
const forgedRevoke = await fetch(`${BASE}/api/hotspot/reconnect/revoke`, {
  method: "POST", headers: { "content-type": "application/json", Cookie: `mwc_hotspot_reconnect=${reconnectUsername}.not-the-secret` }, body: JSON.stringify({}),
});
const afterForgedRevoke = reconnectUsername ? await db.hotspotReconnectCredential.findUnique({ where: { username: reconnectUsername } }) : null;
check("knowing the random RADIUS username alone cannot revoke a credential", forgedRevoke.status === 200 && forgedRevoke.ok && !afterForgedRevoke?.revokedAt);

banner("7. recovered credential hand-back and RADIUS enforcement");
const chapHandback = await fetch(`${BASE}/api/hotspot/mikrotik/reconnect`, {
  method: "POST",
  headers: { "content-type": "application/json", Cookie: `mwc_hotspot_reconnect=${reconnectCookie}` },
  body: JSON.stringify({ mac: MAC_A, nas: "NAS-LKK-01", chapIdHex: "01", chapChallengeHex: "00112233445566778899aabbccddeeff" }),
});
const chapBody = await chapHandback.json();
check("RouterOS hand-back returns one-time CHAP response", chapHandback.status === 200 && chapBody.data?.username === reconnectUsername && /^[a-f0-9]{32}$/i.test(chapBody.data?.password ?? ""));
const wrongMacHandback = await fetch(`${BASE}/api/hotspot/mikrotik/reconnect`, {
  method: "POST",
  headers: { "content-type": "application/json", Cookie: `mwc_hotspot_reconnect=${reconnectCookie}` },
  body: JSON.stringify({ mac: "AA:BB:CC:DD:EE:99", nas: "NAS-LKK-01", chapIdHex: "01", chapChallengeHex: "00112233445566778899aabbccddeeff" }),
});
check("hand-back rejects a different client MAC", wrongMacHandback.status === 401);
const radiusHeaders = { "content-type": "application/json", "x-radius-secret": process.env.RADIUS_REST_SECRET ?? "" };
const unknownNasAccounting = await fetch(`${BASE}/api/aaa/radius/accounting`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ statusType: "START", sessionKey: `unknown-nas-${Date.now()}`, userName: code, nasIdentifier: "NAS-NOT-REGISTERED" }),
});
const unknownNasRow = await db.nASDevice.findUnique({ where: { code: "NAS-NOT-REGISTERED" } });
const unknownNasBody = await unknownNasAccounting.json().catch(() => ({})) as { anomaly?: string };
check("accounting rejects unknown NAS without auto-registering it", unknownNasAccounting.status === 200 && unknownNasBody.anomaly === "UNKNOWN_NAS" && !unknownNasRow);
const voucherRadiusAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: code, password: code, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
});
check("RADIUS accepts voucher on its registered NAS", voucherRadiusAuth.status === 200);
const wrongNasVoucherAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: code, password: code, authMethod: "PAP", nasIdentifier: "NAS-NOT-REGISTERED", callingStationId: MAC_A }),
});
check("RADIUS rejects voucher from a different NAS", wrongNasVoucherAuth.status === 401);
const radiusAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: reconnectUsername, password: reconnectSecret, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
});
check("RADIUS accepts the valid recovered credential", radiusAuth.status === 200);
const radiusBody = await radiusAuth.json();
check("RADIUS returns the decrypted cleartext only for FreeRADIUS proof verification", typeof radiusBody["control:Cleartext-Password"] === "string" && radiusBody["control:Cleartext-Password"] === reconnectSecret);
const chapAuthorize = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: reconnectUsername, password: "", authMethod: "CHAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
});
check("RADIUS CHAP branch supplies the decrypted secret for local challenge verification", chapAuthorize.status === 200);
const wrongNasAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: reconnectUsername, password: reconnectSecret, authMethod: "PAP", nasIdentifier: "NAS-OTHER", callingStationId: MAC_A }),
});
check("RADIUS rejects reconnect credential on a different NAS", wrongNasAuth.status === 401);
const wrongDeviceAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: reconnectUsername, password: reconnectSecret, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: "AA:BB:CC:DD:EE:99" }),
});
check("RADIUS rejects cross-device credential replay", wrongDeviceAuth.status === 401);

banner("8. accounting continuity and explicit revocation");
const nasRow = await db.nASDevice.findUnique({ where: { code: "NAS-LKK-01" } });
const sessionKey = `hs-recovery-${Date.now()}`;
const acctCall = async (statusType: "START" | "INTERIM" | "STOP", inputOctets: number, outputOctets: number) => fetch(`${BASE}/api/aaa/radius/accounting`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({
    statusType, sessionKey, userName: reconnectUsername, nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress,
    nasIp: nasRow?.ipAddress, framedIp: stepIp(8), callingStationId: MAC_A,
    inputOctets, outputOctets, sessionTimeSec: statusType === "START" ? 0 : 60,
  }),
});
const usageBefore = await db.subscription.findUnique({ where: { id: activeSub!.id }, select: { dataUsedMb: true } });
const acctStart = await acctCall("START", 0, 0);
const anonymousAfterAccounting = await api("GET", hotspotAccountPath, undefined, stepIp(8));
check("historical MAC/NAS accounting proof cannot mint a reconnect cookie without OTP recovery",
  anonymousAfterAccounting.json.data?.authenticated === false &&
    anonymousAfterAccounting.json.data?.subscription === undefined &&
    !/mwc_hotspot_reconnect=/.test(anonymousAfterAccounting.headers.get("set-cookie") ?? ""));
const authenticatedHotspotView = await api("GET", hotspotAccountPath, undefined, stepIp(8), undefined, reconnectCookie);
check("after RADIUS Accounting-Start the device sees its current plan and active balance",
  authenticatedHotspotView.json.data?.authenticated === true
    && authenticatedHotspotView.json.data?.subscription?.product === dayPass.name
    && authenticatedHotspotView.json.data?.subscription?.remainingMb !== undefined
    && authenticatedHotspotView.json.data?.subscription?.allowanceMb !== undefined,
  JSON.stringify(authenticatedHotspotView.json.data?.subscription ?? {}).slice(0, 240));
const directHotspotView = await api("GET", "/api/hotspot/account", undefined, stepIp(8), undefined, reconnectCookie);
check("a customer can open /hotspot directly without NAS query parameters",
  directHotspotView.json.data?.authenticated === true
    && directHotspotView.json.data?.subscription?.product === dayPass.name);
const authenticatedHotspotHistory = await api("GET", `${hotspotAccountPath}&history=1`, undefined, stepIp(8), undefined, reconnectCookie);
check("after RADIUS Accounting-Start the device can load its 14-day usage history",
  authenticatedHotspotHistory.json.data?.authenticated === true
    && authenticatedHotspotHistory.json.data?.dailyUsage?.days?.length === 14
    && authenticatedHotspotHistory.json.data?.dailyUsage?.timeZone === "Africa/Lagos");
const nasAddressHotspotView = await api("GET",
  `/api/hotspot/account?mac=${encodeURIComponent(MAC_A)}&nas=${encodeURIComponent(nasRow?.ipAddress ?? "")}`,
  undefined, stepIp(8), undefined, reconnectCookie);
check("private usage view also accepts the exact registered NAS IP",
  nasAddressHotspotView.json.data?.authenticated === true
    && nasAddressHotspotView.json.data?.subscription?.product === dayPass.name);
const liveStatus = await api("GET", `/api/hotspot/status?mac=${encodeURIComponent(MAC_A)}&ip=${encodeURIComponent(stepIp(8))}&nas=NAS-LKK-01`, undefined, stepIp(8));
check("status confirms a fresh session from the same client IP", liveStatus.status === 200 && liveStatus.json.data?.online === true);
const acctInterim = await acctCall("INTERIM", 1048576, 2097152);
const acctStop = await acctCall("STOP", 2097152, 4194304);
const radiusSession = await db.radiusSession.findUnique({ where: { sessionKey } });
check("RADIUS accounting Start/Interim/Stop resolve the recovered username", acctStart.status === 200 && acctInterim.status === 200 && acctStop.status === 200 && radiusSession?.subscriptionId === activeSub!.id);
const usageAfter = await db.subscription.findUnique({ where: { id: activeSub!.id }, select: { dataUsedMb: true } });
check("accounting advances the original subscription data balance", !!usageBefore && !!usageAfter && usageAfter.dataUsedMb > usageBefore.dataUsedMb && radiusSession?.status === "STOPPED");
const offlineHotspotView = await api("GET", hotspotAccountPath, undefined, stepIp(8), undefined, reconnectCookie);
check("the device-bound portal keeps authorized plan/history access after Accounting-Stop",
  offlineHotspotView.json.data?.authenticated === true && offlineHotspotView.json.data?.online === false
    && offlineHotspotView.json.data?.subscription?.product === dayPass.name);
const stoppedStatus = await api("GET", `/api/hotspot/status?mac=${encodeURIComponent(MAC_A)}&ip=${encodeURIComponent(stepIp(8))}&nas=NAS-LKK-01`, undefined, stepIp(8));
check("status goes offline after Accounting-Stop", stoppedStatus.status === 200 && stoppedStatus.json.data?.online === false);
// Rotate once more to prove that recovery invalidates the previous credential.
 // Consumed challenges retain the production 60-second resend cooldown; wait
 // for that persisted cooldown rather than weakening the production policy.
const previousChallenge = await db.hotspotRecoveryChallenge.findUnique({
  where: { subscriptionId: activeSub!.id },
  select: { createdAt: true },
});
const recoveryCooldownRemaining = Math.max(0, 60_000 - (Date.now() - (previousChallenge?.createdAt.getTime() ?? 0)));
if (recoveryCooldownRemaining > 0) {
  console.log(`Waiting ${Math.ceil(recoveryCooldownRemaining / 1000)}s for the recovery resend cooldown...`);
  await new Promise((resolve) => setTimeout(resolve, recoveryCooldownRemaining));
}
const recoveryRequest2 = await api("POST", "/api/hotspot/recovery/request", {
  email: EMAIL, subscriptionReference: activeSub!.reference,
}, stepIp(9));
const recoveryCode2 = recoveryRequest2.json.data?.devVerificationCode as string | undefined;
const verify2 = await fetch(`${BASE}/api/hotspot/recovery/verify`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-forwarded-for": stepIp(9) },
  body: JSON.stringify({
    email: EMAIL, subscriptionReference: activeSub!.reference, code: recoveryCode2,
    mac: MAC_A, nas: "NAS-LKK-01", ip: stepIp(9),
  }),
});
const cookie2 = /mwc_hotspot_reconnect=([^;]+)/.exec(verify2.headers.get("set-cookie") ?? "")?.[1] ?? "";
const [username2, secret2] = cookie2.split(".");
const credential2 = username2 ? await db.hotspotReconnectCredential.findUnique({ where: { username: username2 } }) : null;
const credential1AfterRotation = await db.hotspotReconnectCredential.findUnique({ where: { username: reconnectUsername } });
check("second recovery rotates and revokes the previous credential", verify2.status === 200 && !!credential2 && !!credential1AfterRotation?.revokedAt && credential1AfterRotation.revocationReason === "RECOVERY_ROTATION");
const oldAfterRotation = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: reconnectUsername, password: reconnectSecret, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
});
check("RADIUS rejects previous credential after rotation", oldAfterRotation.status === 401);
const newAfterRotation = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: username2, password: secret2, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
});
check("RADIUS accepts only the newly rotated credential", newAfterRotation.status === 200);
const activeReconnectCookie = cookie2;
const activeReconnectUsername = username2;
const activeReconnectSecret = secret2;

const beforeRevoke = await db.hotspotReconnectCredential.findUnique({ where: { username: activeReconnectUsername } });
const revoke = await fetch(`${BASE}/api/hotspot/reconnect/revoke`, {
  method: "POST", headers: { "content-type": "application/json", Cookie: `mwc_hotspot_reconnect=${activeReconnectCookie}` }, body: JSON.stringify({}),
});
const afterRevoke = await db.hotspotReconnectCredential.findUnique({ where: { username: activeReconnectUsername } });
check("customer revoke marks the credential revoked", revoke.status === 200 && !!beforeRevoke && !!afterRevoke?.revokedAt);
const revokedAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
  method: "POST", headers: radiusHeaders,
  body: JSON.stringify({ userName: activeReconnectUsername, password: activeReconnectSecret, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
});
check("RADIUS rejects revoked reconnect credentials", revokedAuth.status === 401);

// A wallet subscription has no voucherId. It must still receive a reconnect
// credential because RADIUS authorizes HFXD identities against the active
// subscription, service, device and NAS bindings — not a voucher row.
const portalHotspotService = services.find((s) => s.name === `Hotspot device ${MAC_A}`);
const portalAccountForBuy = await db.customerAccount.findUnique({ where: { accountNumber: acct! } });
const portalProduct = await db.product.findUnique({ where: { id: dayPass.id } });
if (portalAccountForBuy && portalProduct) {
  await db.wallet.update({ where: { customerAccountId: portalAccountForBuy.id }, data: { balance: portalProduct.retailPrice } });
  const walletPurchase = await api("POST", "/api/mobile/subscriptions", {
    serviceId: portalHotspotService?.id, productId: dayPass.id, activationMode: "NOW",
  }, stepIp(4), token);
  const walletCookie = /mwc_hotspot_reconnect=([^;]+)/.exec(walletPurchase.headers.get("set-cookie") ?? "")?.[1] ?? "";
  check("wallet purchase activates the plan and issues an HttpOnly reconnect cookie", walletPurchase.status === 201 && !!walletCookie && /httponly/i.test(walletPurchase.headers.get("set-cookie") ?? ""));
  const walletHandback = await api("POST", "/api/hotspot/mikrotik/reconnect", {
    mac: MAC_A, nas: "NAS-LKK-01", chapIdHex: "01", chapChallengeHex: "00112233445566778899aabbccddeeff",
  }, stepIp(4), undefined, walletCookie);
  check("wallet-funded subscription can complete RouterOS CHAP reconnect", walletHandback.status === 200 && /^HFXD-[A-F0-9]{32}$/.test(walletHandback.json.data?.username ?? ""));
  const [walletReconnectUsername, walletReconnectSecret] = walletCookie.split(".");
  const walletRadiusAuth = await fetch(`${BASE}/api/aaa/radius/authorize`, {
    method: "POST", headers: { "content-type": "application/json", "x-radius-secret": process.env.RADIUS_REST_SECRET ?? "" },
    body: JSON.stringify({ userName: walletReconnectUsername, password: walletReconnectSecret, authMethod: "PAP", nasIdentifier: "NAS-LKK-01", radiusSourceIp: nasAddress?.ipAddress, callingStationId: MAC_A }),
  });
  check("RADIUS accepts reconnect credentials for a wallet subscription without voucherId", walletRadiusAuth.status === 200);
  const walletAccounting = await fetch(`${BASE}/api/aaa/radius/accounting`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-radius-secret": process.env.RADIUS_REST_SECRET ?? "" },
    body: JSON.stringify({
      statusType: "Start",
      sessionKey: "wallet-session-" + ts,
      acctSessionId: "wallet-acct-" + ts,
      userName: walletReconnectUsername,
      nasIdentifier: "NAS-LKK-01",
      radiusSourceIp: nasAddress?.ipAddress,
      callingStationId: MAC_A,
      framedIp: stepIp(4),
    }),
  });
  const walletPortalView = await api("GET", hotspotAccountPath, undefined, stepIp(4), undefined, walletCookie);
  check("wallet-funded hotspot account view accepts its device-bound cookie after RADIUS accounting",
    walletAccounting.status === 200 && walletPortalView.status === 200 &&
      walletPortalView.json.data?.authenticated === true &&
      walletPortalView.json.data?.subscription !== undefined,
    JSON.stringify({ accountingStatus: walletAccounting.status, portal: walletPortalView.json.data }));
  const selectedReconnect = await api("POST", "/api/mobile/hotspot/reconnect", { serviceId: portalHotspotService?.id }, stepIp(4), token);
  const selectedCookie = /mwc_hotspot_reconnect=([^;]+)/.exec(selectedReconnect.headers.get("set-cookie") ?? "")?.[1] ?? "";
  check("per-service Reconnect action issues its own HttpOnly device-bound cookie", selectedReconnect.status === 200 && !!selectedCookie && /httponly/i.test(selectedReconnect.headers.get("set-cookie") ?? "") && !!selectedReconnect.json.data?.loginUrl);
  const selectedHandback = await api("POST", "/api/hotspot/mikrotik/reconnect", {
    mac: MAC_A, nas: "NAS-LKK-01", chapIdHex: "01", chapChallengeHex: "00112233445566778899aabbccddeeff",
  }, stepIp(4), undefined, selectedCookie);
  check("per-service Reconnect cookie passes the CHAP hand-back", selectedHandback.status === 200);
} else {
  check("wallet reconnect integration prerequisites exist", false, "customer wallet or product row missing");
}

banner("8b. customer auto-renew atomicity under concurrent requests");
{
  const email = `auto-renew-atomic-${ts}@heedfx.ng`;
  let accountId = "";
  let customerId = "";
  let portalUserId = "";
  let serviceId = "";
  let subscriptionId = "";
  try {
    const registration = await api("POST", "/api/mobile/auth/register", {
      name: "Auto-renew atomicity CI probe", email, password: "auto-renew-pass-9",
    }, stepIp(20));
    const loginResult = await api("POST", "/api/mobile/auth/login", {
      email, password: "auto-renew-pass-9",
    }, stepIp(21));
    const token = loginResult.json?.data?.token as string | undefined;
    const portalUser = await db.customerPortalUser.findUnique({
      where: { email }, include: { account: { select: { id: true, customerId: true } } },
    });
    accountId = portalUser?.account.id ?? "";
    customerId = portalUser?.account.customerId ?? "";
    portalUserId = portalUser?.id ?? "";
    const product = await db.product.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
    if (registration.status !== 201 || loginResult.status !== 200 || !token || !portalUser || !product) {
      throw new Error(`fixture setup failed: register=${registration.status}, login=${loginResult.status}, account=${!!accountId}, product=${!!product}`);
    }
    const service = await db.service.create({
      data: {
        code: `HFX-S-AR-${ts}`, customerAccountId: accountId, type: "PPPOE",
        name: "Auto-renew atomicity fixture", locationText: "CI fixture",
        nasDeviceId: null, networkIdentity: `auto-renew-${ts}`,
        status: "PENDING_INSTALL", notes: "Temporary auto-renew atomicity fixture",
      },
    });
    serviceId = service.id;
    const subscription = await db.subscription.create({
      data: {
        reference: `HFX-SUB-AR-${ts}`, customerAccountId: accountId,
        serviceId, productId: product.id, status: "ACTIVE", source: "WALLET",
        autoRenew: false, dataAllowanceMb: product.dataAllowanceMb,
        fupPolicyId: product.fupPolicyId,
        fupState: product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
        priceAtPurchase: product.retailPrice, speedSnapshotDl: product.downloadKbps,
        speedSnapshotUl: product.uploadKbps, activationTime: new Date(),
        expiryTime: new Date(Date.now() + 86400000),
      },
    });
    subscriptionId = subscription.id;
    const responses = await Promise.all([0, 1].map(async (index) => {
      const result = await api("POST", `/api/mobile/subscriptions/${subscriptionId}/auto-renew`,
        { enabled: true }, stepIp(22 + index), token);
      return result.status;
    }));
    const replay = await api("POST", `/api/mobile/subscriptions/${subscriptionId}/auto-renew`,
      { enabled: true }, stepIp(24), token);
    const [eventCount, auditCount, final] = await Promise.all([
      db.subscriptionEvent.count({ where: { subscriptionId, event: "AUTO_RENEW_CHANGE" } }),
      db.auditLog.count({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } }),
      db.subscription.findUnique({ where: { id: subscriptionId }, select: { autoRenew: true } }),
    ]);
    check("two concurrent auto-renew enables yield one 200 and one 409",
      responses.filter((status) => status === 200).length === 1
        && responses.filter((status) => status === 409).length === 1,
      `HTTP=[${responses.join(",")}]`);
    check("auto-renew preference, lifecycle event and audit commit exactly once",
      eventCount === 1 && auditCount === 1 && final?.autoRenew === true,
      `events=${eventCount}, audits=${auditCount}, final=${final?.autoRenew}`);
    check("same-state auto-renew replay conflicts without duplicate audit",
      replay.status === 409 && eventCount === 1 && auditCount === 1,
      `replay=${replay.status}, events=${eventCount}, audits=${auditCount}`);
  } catch (error) {
    check("auto-renew atomicity integration fixture completes", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    if (subscriptionId) {
      await db.subscriptionEvent.deleteMany({ where: { subscriptionId } });
      await db.auditLog.deleteMany({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } });
      await db.subscription.deleteMany({ where: { id: subscriptionId } });
    }
    if (serviceId) await db.service.deleteMany({ where: { id: serviceId } });
    if (portalUserId) {
      await db.auditLog.deleteMany({
        where: { entityType: "CustomerPortalUser", entityId: portalUserId, action: { in: ["PORTAL_REGISTER", "PORTAL_LOGIN"] } },
      });
      await db.customerSession.deleteMany({ where: { portalUserId } });
      await db.customerPortalUser.deleteMany({ where: { id: portalUserId } });
    }
    if (accountId) {
      await db.wallet.deleteMany({ where: { customerAccountId: accountId } });
      await db.customerAccount.deleteMany({ where: { id: accountId } });
    }
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } });
  }
}

banner("8b. customer auto-renew atomicity under concurrent requests");
{
  const email = `auto-renew-atomic-${ts}@heedfx.ng`;
  let accountId = "";
  let customerId = "";
  let portalUserId = "";
  let serviceId = "";
  let subscriptionId = "";
  try {
    const registration = await api("POST", "/api/mobile/auth/register", {
      name: "Auto-renew atomicity CI probe", email, password: "auto-renew-pass-9",
    }, stepIp(20));
    const loginResult = await api("POST", "/api/mobile/auth/login", {
      email, password: "auto-renew-pass-9",
    }, stepIp(21));
    const token = loginResult.json?.data?.token as string | undefined;
    const portalUser = await db.customerPortalUser.findUnique({
      where: { email }, include: { account: { select: { id: true, customerId: true } } },
    });
    accountId = portalUser?.account.id ?? "";
    customerId = portalUser?.account.customerId ?? "";
    portalUserId = portalUser?.id ?? "";
    const product = await db.product.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
    if (registration.status !== 201 || loginResult.status !== 200 || !token || !portalUser || !product) {
      throw new Error(`fixture setup failed: register=${registration.status}, login=${loginResult.status}, account=${!!accountId}, product=${!!product}`);
    }
    const service = await db.service.create({
      data: {
        code: `HFX-S-AR-${ts}`, customerAccountId: accountId, type: "PPPOE",
        name: "Auto-renew atomicity fixture", locationText: "CI fixture",
        nasDeviceId: null, networkIdentity: `auto-renew-${ts}`,
        status: "PENDING_INSTALL", notes: "Temporary auto-renew atomicity fixture",
      },
    });
    serviceId = service.id;
    const subscription = await db.subscription.create({
      data: {
        reference: `HFX-SUB-AR-${ts}`, customerAccountId: accountId,
        serviceId, productId: product.id, status: "ACTIVE", source: "WALLET",
        autoRenew: false, dataAllowanceMb: product.dataAllowanceMb,
        fupPolicyId: product.fupPolicyId,
        fupState: product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
        priceAtPurchase: product.retailPrice, speedSnapshotDl: product.downloadKbps,
        speedSnapshotUl: product.uploadKbps, activationTime: new Date(),
        expiryTime: new Date(Date.now() + 86400000),
      },
    });
    subscriptionId = subscription.id;
    const responses = await Promise.all([0, 1].map(async (index) => {
      const result = await api("POST", `/api/mobile/subscriptions/${subscriptionId}/auto-renew`,
        { enabled: true }, stepIp(22 + index), token);
      return result.status;
    }));
    const replay = await api("POST", `/api/mobile/subscriptions/${subscriptionId}/auto-renew`,
      { enabled: true }, stepIp(24), token);
    const [eventCount, auditCount, final] = await Promise.all([
      db.subscriptionEvent.count({ where: { subscriptionId, event: "AUTO_RENEW_CHANGE" } }),
      db.auditLog.count({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } }),
      db.subscription.findUnique({ where: { id: subscriptionId }, select: { autoRenew: true } }),
    ]);
    check("two concurrent auto-renew enables yield one 200 and one 409",
      responses.filter((status) => status === 200).length === 1
        && responses.filter((status) => status === 409).length === 1,
      `HTTP=[${responses.join(",")}]`);
    check("auto-renew preference, lifecycle event and audit commit exactly once",
      eventCount === 1 && auditCount === 1 && final?.autoRenew === true,
      `events=${eventCount}, audits=${auditCount}, final=${final?.autoRenew}`);
    check("same-state auto-renew replay conflicts without duplicate audit",
      replay.status === 409 && eventCount === 1 && auditCount === 1,
      `replay=${replay.status}, events=${eventCount}, audits=${auditCount}`);
  } catch (error) {
    check("auto-renew atomicity integration fixture completes", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    if (subscriptionId) {
      await db.subscriptionEvent.deleteMany({ where: { subscriptionId } });
      await db.auditLog.deleteMany({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } });
      await db.subscription.deleteMany({ where: { id: subscriptionId } });
    }
    if (serviceId) await db.service.deleteMany({ where: { id: serviceId } });
    if (portalUserId) {
      await db.auditLog.deleteMany({
        where: { entityType: "CustomerPortalUser", entityId: portalUserId, action: { in: ["PORTAL_REGISTER", "PORTAL_LOGIN"] } },
      });
      await db.customerSession.deleteMany({ where: { portalUserId } });
      await db.customerPortalUser.deleteMany({ where: { id: portalUserId } });
    }
    if (accountId) {
      await db.wallet.deleteMany({ where: { customerAccountId: accountId } });
      await db.customerAccount.deleteMany({ where: { id: accountId } });
    }
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } });
  }
}

banner("10. payment initiation idempotency intent and concurrent replay");
{
  const key = `ci-payment-idem-${ts}`;
  const keys = [key, `${key}-race`];
  const createdPaymentIds: string[] = [];
  let persistedKeys: Array<string | null> = [];
  try {
    const staffLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "chinedu.okafor@heedfx.ng", password: process.env.HFX_DEMO_SEED_PASSWORD ?? "demo123" }),
    });
    const staffBody = await staffLogin.json().catch(() => ({}));
    const staffCookie = /hfx_session=([^;]+)/.exec(staffLogin.headers.get("set-cookie") ?? "")?.[1];
    const staffUserId = typeof staffBody?.data?.user?.id === "string" ? staffBody.data.user.id : "";
    // Payment rows persist a user-scoped HMAC, never the raw client key.
    // Verify the returned payment ID and this exact digest rather than querying by raw key.
    persistedKeys = keys.map((rawKey) => staffFundingIdempotencyKey(staffUserId, rawKey));
    if (!staffUserId || persistedKeys.some((value) => value === null)) {
      throw new Error("staff identity or idempotency digest fixture is unavailable");
    }
    const accounts = (await db.customerAccount.findMany({
      include: { wallet: true },
      orderBy: { createdAt: "asc" },
      take: 30,
    })).filter((account) => account.wallet?.status === "ACTIVE");
    if (!staffBody.ok || !staffCookie || accounts.length < 2) {
      throw new Error(`fixture prerequisites missing: login=${staffLogin.status}, cookie=${!!staffCookie}, fundedAccounts=${accounts.length}`);
    }
    const postPayment = async (accountId: string, amountNaira: number, idempotencyKey: string) => {
      const response = await fetch(`${BASE}/api/payments`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `hfx_session=${staffCookie}`,
          origin: BASE,
        },
        body: JSON.stringify({ accountId, amountNaira, provider: "MOCK", idempotencyKey }),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    };
    const first = await postPayment(accounts[0].id, 123.45, key);
    const firstId = first.body?.data?.payment?.id as string | undefined;
    if (firstId) createdPaymentIds.push(firstId);
    check("first funding initiation creates one payment", first.status === 201 && !!firstId,
      `HTTP ${first.status}`);
    const replay = await postPayment(accounts[0].id, 123.45, key);
    check("same idempotency key and identical intent safely replays",
      replay.status === 200 && replay.body?.data?.deduplicated === true
        && replay.body?.data?.payment?.id === firstId,
      `HTTP ${replay.status}`);
    const crossAccount = await postPayment(accounts[1].id, 123.45, key);
    check("reusing a payment key for a different customer account returns 409",
      crossAccount.status === 409 && crossAccount.body?.error?.code === "IDEMPOTENCY_CONFLICT",
      `HTTP ${crossAccount.status}`);
    const changedAmount = await postPayment(accounts[0].id, 123.46, key);
    check("reusing a payment key with a different amount returns 409",
      changedAmount.status === 409 && changedAmount.body?.error?.code === "IDEMPOTENCY_CONFLICT",
      `HTTP ${changedAmount.status}`);

    const race = await Promise.all([
      postPayment(accounts[0].id, 234.56, keys[1]),
      postPayment(accounts[0].id, 234.56, keys[1]),
    ]);
    const raceIds = race
      .map((result) => result.body?.data?.payment?.id)
      .filter((id): id is string => typeof id === "string");
    const uniqueRaceIds = [...new Set(raceIds)];
    createdPaymentIds.push(...uniqueRaceIds);
    const raceRow = uniqueRaceIds.length === 1
      ? await db.payment.findUnique({ where: { id: uniqueRaceIds[0] } })
      : null;
    const raceKeyMatches = !!raceRow && raceRow.idempotencyKey === persistedKeys[1];
    check("concurrent identical payment requests both resolve without a duplicate payment",
      race.filter((result) => result.status === 201).length === 1
        && race.filter((result) => result.status === 200 && result.body?.data?.deduplicated === true).length === 1
        && raceIds.length === 2
        && uniqueRaceIds.length === 1
        && !!raceRow
        && raceKeyMatches
        && raceRow.amount === 23456
        && raceRow.customerAccountId === accounts[0].id,
      `HTTP=[${race.map((result) => result.status).join(",")}], responseIds=${raceIds.length}, uniqueIds=${uniqueRaceIds.length}, persisted=${!!raceRow}, scopedKeyMatch=${raceKeyMatches}`);
  } catch (error) {
    check("payment idempotency integration prerequisites and requests complete", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    const rows = await db.payment.findMany({ where: { idempotencyKey: { in: persistedKeys.filter((value): value is string => value !== null) } }, select: { id: true } });
    const ids = [...new Set([...createdPaymentIds, ...rows.map((payment) => payment.id)])];
    if (ids.length) {
      await db.auditLog.deleteMany({ where: { entityType: "Payment", entityId: { in: ids }, action: { in: ["PAYMENT_INITIATE", "PAYMENT_INITIATE_FAILED"] } } });
      await db.payment.deleteMany({ where: { id: { in: ids } } });
    }
  }
}



banner("9. durable HotSpot disconnect retry queue — idempotency and state recovery");
const queueNas = await db.nASDevice.create({
  data: {
    code: `NAS-Q-${ts.toUpperCase()}`,
    name: "Disposable recovery queue test NAS",
    vendor: "MIKROTIK",
    ipAddress: `10.254.${(Math.floor(Date.now() / 1000) % 253) + 1}.${(Date.now() % 253) + 1}`,
    site: "CI-RECOVERY-QUEUE",
    status: "OFFLINE",
    capabilitiesJson: "{}",
  },
});
const queueUsername = `HFXD-Q-${hexTail.toUpperCase()}`;
const queueIdempotencyKey = `hotspot-recovery:${queueNas.id}:${queueUsername}`;
await db.hotspotReconnectCredential.create({
  data: {
    username: queueUsername,
    secretDigest: "0".repeat(64),
    secretCiphertext: "integration-test-only",
    subscriptionId: activeSub!.id,
    serviceId: activeSub!.serviceId,
    deviceMac: MAC_A,
    nasDeviceId: queueNas.id,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    lastUsedAt: new Date(),
  },
});
const queueCalls = await Promise.allSettled([
  disconnectHotspotCredentialSessions([queueUsername]),
  disconnectHotspotCredentialSessions([queueUsername]),
]);
check("concurrent disconnect attempts complete without losing queue work", queueCalls.every((x) => x.status === "fulfilled"), JSON.stringify(queueCalls.map((x) => x.status)));
let queueJob = await db.hotspotDisconnectJob.findUnique({ where: { idempotencyKey: queueIdempotencyKey } });
check("failed live disconnect is durably queued exactly once", !!queueJob && queueJob.status === "PENDING" && queueJob.attempts === 0);
check("concurrent retries do not create duplicate idempotency jobs", await db.hotspotDisconnectJob.count({ where: { idempotencyKey: queueIdempotencyKey } }) === 1);
if (queueJob) {
  await db.hotspotDisconnectJob.update({
    where: { id: queueJob.id },
    data: { status: "ESCALATED", attempts: 8, lastAttemptAt: new Date(), lastError: "integration escalation" },
  });
  await disconnectHotspotCredentialSessions([queueUsername]);
  queueJob = await db.hotspotDisconnectJob.findUnique({ where: { idempotencyKey: queueIdempotencyKey } });
  check("a new failed recovery requeues an escalated job with a clean retry budget",
    !!queueJob && queueJob.status === "PENDING" && queueJob.attempts === 0 && queueJob.maxAttempts === 8 && queueJob.lastError === null);
  await db.hotspotDisconnectJob.update({
    where: { id: queueJob!.id },
    data: { status: "CONFIRMED", attempts: 2, resolvedAt: new Date(), lastError: null },
  });
  await disconnectHotspotCredentialSessions([queueUsername]);
  queueJob = await db.hotspotDisconnectJob.findUnique({ where: { idempotencyKey: queueIdempotencyKey } });
  check("confirmed disconnect jobs are never reopened by duplicate revocation", queueJob?.status === "CONFIRMED" && !!queueJob.resolvedAt);
}
await db.hotspotDisconnectJob.deleteMany({ where: { idempotencyKey: queueIdempotencyKey } });
await db.enforcementLog.deleteMany({ where: { nasDeviceId: queueNas.id } });
await db.hotspotReconnectCredential.delete({ where: { username: queueUsername } });
await db.nASDevice.delete({ where: { id: queueNas.id } });

// --- 10. customer service-cap concurrency (AX-67) ---
banner("10. customer service creation cap under concurrent HTTP requests");
const capEmail = `service-cap-${ts}@heedfx.ng`;
let capAccountId = "";
let capPortalUserId = "";
try {
  const capRegister = await api("POST", "/api/mobile/auth/register", {
    name: "Service Cap Concurrency Probe",
    email: capEmail,
    password: "service-cap-pass-9",
  }, stepIp(10));
  const capLogin = await api("POST", "/api/mobile/auth/login", {
    email: capEmail,
    password: "service-cap-pass-9",
    deviceLabel: "CI service-cap probe",
  }, stepIp(10));
  const capToken = capLogin.json.data?.token as string | undefined;
  const capUser = await db.customerPortalUser.findUnique({
    where: { email: capEmail },
    include: { account: { select: { id: true } } },
  });
  capAccountId = capUser?.account.id ?? "";
  capPortalUserId = capUser?.id ?? "";
  if (capRegister.status !== 201 || capLogin.status !== 200 || !capToken || !capAccountId) {
    throw new Error(`fixture setup failed: register=${capRegister.status}, login=${capLogin.status}, account=${!!capAccountId}`);
  }
  for (let i = 0; i < 11; i++) {
    await db.service.create({
      data: {
        code: `HFX-S-CAP-${ts}-${i}`,
        customerAccountId: capAccountId,
        type: "PPPOE",
        name: `Cap fixture ${i}`,
        locationText: "CI service-cap concurrency fixture",
        nasDeviceId: null,
        networkIdentity: `service-cap-${ts}-${i}`,
        status: "PENDING_INSTALL",
        notes: "Temporary CI fixture",
      },
    });
  }
  const capResponses = await Promise.all(Array.from({ length: 5 }, async (_, i) => {
    const response = await fetch(`${BASE}/api/mobile/services`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${capToken}` },
      body: JSON.stringify({
        name: `Concurrent service ${i}`,
        locationText: "CI service-cap concurrency probe",
        type: "PPPOE",
      }),
    });
    return { status: response.status, json: await response.json().catch(() => ({})) };
  }));
  const capStatuses = capResponses.map((response) => response.status);
  const capCount = await db.service.count({ where: { customerAccountId: capAccountId } });
  const capSuccess = capResponses.find((response) => response.status === 201);
  const createdServiceId = capSuccess?.json?.data?.service?.id as string | undefined;
  const auditCount = createdServiceId ? await db.auditLog.count({
    where: { action: "SERVICE_CREATE", entityType: "Service", entityId: createdServiceId },
  }) : 0;
  check("five concurrent HTTP creates at 11/12 yield one success and four cap rejections",
    capStatuses.filter((status) => status === 201).length === 1
      && capStatuses.filter((status) => status === 400).length === 4
      && capCount === 12,
    `statuses=[${capStatuses.join(",")}], final services=${capCount}`);
  check("successful customer service creation commits its audit event",
    !!createdServiceId && auditCount === 1,
    `service id present=${!!createdServiceId}, audit rows=${auditCount}`);
} catch (error) {
  check("customer service-cap concurrency fixture completed", false,
    error instanceof Error ? error.message : String(error));
} finally {
  const capUser = await db.customerPortalUser.findUnique({
    where: { email: capEmail },
    include: { account: { select: { id: true, customerId: true } } },
  });
  const cleanupAccountId = capUser?.account.id ?? capAccountId;
  if (cleanupAccountId) {
    const cleanupServices = await db.service.findMany({
      where: { customerAccountId: cleanupAccountId },
      select: { id: true },
    });
    if (cleanupServices.length) {
      await db.auditLog.deleteMany({
        where: {
          action: "SERVICE_CREATE",
          entityType: "Service",
          entityId: { in: cleanupServices.map((service) => service.id) },
        },
      });
    }
    await db.service.deleteMany({ where: { customerAccountId: cleanupAccountId } });
  }
  if (capUser) {
    await db.auditLog.deleteMany({
      where: {
        entityType: "CustomerPortalUser",
        entityId: capUser.id,
        action: { in: ["PORTAL_REGISTER", "PORTAL_LOGIN"] },
      },
    });
    await db.customerSession.deleteMany({ where: { portalUserId: capUser.id } });
    await db.customerPortalUser.delete({ where: { id: capUser.id } });
    await db.wallet.deleteMany({ where: { customerAccountId: capUser.account.id } });
    await db.customerAccount.delete({ where: { id: capUser.account.id } });
    await db.customer.delete({ where: { id: capUser.account.customerId } });
  }
}

if (portalVoucherSubscriptionId) {
  await db.subscriptionEvent.deleteMany({ where: { subscriptionId: portalVoucherSubscriptionId } });
  await db.auditLog.deleteMany({ where: { entityType: "Subscription", entityId: portalVoucherSubscriptionId } });
  await db.subscription.deleteMany({ where: { id: portalVoucherSubscriptionId } });
}
if (portalVoucherId || portalForeignVoucherId) {
  const voucherIds = [portalVoucherId, portalForeignVoucherId].filter(Boolean);
  await db.voucherTransaction.deleteMany({ where: { voucherId: { in: voucherIds } } });
  await db.voucher.deleteMany({ where: { id: { in: voucherIds } } });
}
if (portalVoucherBatchId) await db.voucherBatch.deleteMany({ where: { id: portalVoucherBatchId } });
if (portalForeignServiceId) await db.service.deleteMany({ where: { id: portalForeignServiceId } });
if (portalForeignAccountId) await db.customerAccount.deleteMany({ where: { id: portalForeignAccountId } });
if (portalForeignCustomerId) await db.customer.deleteMany({ where: { id: portalForeignCustomerId } });

console.log(`\n${failures === 0 ? "JOURNEY COMPLETE — ALL PASS" : `JOURNEY FINISHED WITH ${failures} FAILURES`}`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
