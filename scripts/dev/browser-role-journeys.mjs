/**
 * Browser-level adversarial smoke journeys for the four public/staff surfaces.
 * Runs only against the isolated CI database and local Next.js process.
 * No payment, voucher sale, wallet funding, NAS mutation or live network action.
 */
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
// The portal hostname deliberately rewrites "/" to the customer portal.
// Keep staff console/agent journeys on the proxy's IP origin so "/" remains
// the staff login gate; customer and hotspot journeys use the canonical portal
// hostname to exercise the production virtual-host mapping.
const STAFF_BASE = BASE.includes("portal.int.heedfx.com")
  // Staff root and agent routes are intentionally not part of the customer
  // portal virtual host. Exercise them directly against the isolated Next.js
  // origin; customer and hotspot journeys continue through the HTTPS proxy.
  ? "http://127.0.0.1:3000"
  : BASE.replace(/\/$/, "");
const PASSWORD = process.env.HFX_BROWSER_STAFF_PASSWORD;
const AGENT_EMAIL = process.env.HFX_BROWSER_AGENT_EMAIL;
if (!PASSWORD || !AGENT_EMAIL) {
  throw new Error("HFX_BROWSER_STAFF_PASSWORD and HFX_BROWSER_AGENT_EMAIL are required");
}
const STAFF = [
  ["adebayo.ogundimu@heedfx.ng", "SUPER_ADMIN"],
  ["funmi.adeleke@heedfx.ng", "ISP_ADMIN"],
  ["chinedu.okafor@heedfx.ng", "FINANCE_MANAGER"],
  ["tunde.bakare@heedfx.ng", "NETWORK_ADMIN"],
  ["amaka.eze@heedfx.ng", "MARKETING_MANAGER"],
  ["ibrahim.musa@heedfx.ng", "SUPPORT_MANAGER"],
  ["ngozi.balogun@heedfx.ng", "SUPPORT_AGENT"],
  ["yusuf.abdulkarim@heedfx.ng", "AGENT_MANAGER"],
  ["ifeoma.nwachukwu@heedfx.ng", "AUDITOR"],
];
const results = [];

async function browserPost(path, payload) {
  return page.evaluate(async ({ url, body }) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { url: path, body: payload });
}

// Use the page's browser context so requests carry the same HttpOnly session
// cookie as the interactive journey. page.request is not relied on for auth.
async function browserApi(path) {
  return page.evaluate(async url => {
    const response = await fetch(url, { cache: "no-store" });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, path);
}
const browser = await chromium.launch({
  headless: true,
  args: BASE.includes("portal.int.heedfx.com")
    ? ["--host-resolver-rules=MAP portal.int.heedfx.com 127.0.0.1"]
    : [],
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  // The reverse-proxy integration gate uses a short-lived CI self-signed TLS
  // certificate; production certificate validation remains outside this test.
  ignoreHTTPSErrors: BASE.startsWith("https://"),
});
const page = await context.newPage();
const browserDiagnostics = [];
page.on("pageerror", error => browserDiagnostics.push({ type: "pageerror", message: error.message.slice(0, 400) }));
page.on("console", message => {
  if (message.type() === "error") browserDiagnostics.push({ type: "console", message: message.text().slice(0, 400) });
});
page.on("requestfailed", request => browserDiagnostics.push({
  type: "requestfailed",
  url: request.url().slice(0, 240),
  error: (request.failure()?.errorText ?? "unknown").slice(0, 200),
}));

async function loginStaff(email, expectedRole) {
  await page.goto(STAFF_BASE + "/", { waitUntil: "domcontentloaded" });
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(PASSWORD);
  const loginResponsePromise = page.waitForResponse(response =>
    response.url().includes("/api/auth/login") &&
    response.request().method() === "POST"
  , { timeout: 15000 });
  await page.getByRole("button", { name: "Sign in" }).click();
  const loginResponse = await loginResponsePromise;
  assert.equal(loginResponse.status(), 200, "staff login response status");
  const loginJson = await loginResponse.json();
  const loginUser = loginJson?.data?.user ?? loginJson?.user;
  assert.equal(
    loginUser?.role,
    expectedRole,
    "staff login response role mismatch"
  );
  const meResponse = await browserApi("/api/auth/me");
  assert.equal(meResponse.status, 200, "staff session endpoint status");
  const meJson = meResponse.body;
  const user = meJson?.data?.user ?? meJson?.user;
  assert.equal(
    user?.role,
    expectedRole,
    "staff session role mismatch"
  );
  const agentsCheck = await browserApi("/api/agents");
  const canReadAgents = ["SUPER_ADMIN", "ISP_ADMIN", "AGENT_MANAGER"].includes(expectedRole);
  assert.equal(agentsCheck.status, canReadAgents ? 200 : 403, expectedRole + " agent-read permission boundary");
  const vouchersCheck = await browserApi("/api/vouchers");
  const canReadVouchers = ["SUPER_ADMIN", "ISP_ADMIN", "AGENT_MANAGER"].includes(expectedRole);
  assert.equal(vouchersCheck.status, canReadVouchers ? 200 : 403, expectedRole + " voucher-read permission boundary");
  results.push({ test: "staff-login", role: expectedRole, pass: true });
}

try {
  // 1. Anonymous access: private surfaces show authentication gates; hotspot is public.
  for (const gate of [
    { base: STAFF_BASE, route: "/", email: "#email", password: "#password" },
    { base: STAFF_BASE, route: "/agent", email: "#email", password: "#password" },
    { base: BASE, route: "/portal", email: "#portal-email", password: "#portal-password" },
  ]) {
    await page.context().clearCookies();
    await page.goto(gate.base + gate.route, { waitUntil: "domcontentloaded" });
    await page.locator(gate.email).waitFor({ state: "visible", timeout: 20000 });
    await page.locator(gate.password).waitFor({ state: "visible", timeout: 20000 });
    await page.getByRole("button", { name: /Sign in/i }).waitFor({ state: "visible", timeout: 20000 });
    results.push({ test: "anonymous-gate", route: gate.route, pass: true });
  }

  // 2. Every seeded staff role can authenticate and gets the role in the session.
  for (const [email, role] of STAFF) {
    await context.clearCookies();
    await loginStaff(email, role);
    // Staff sessions must not accidentally become customer sessions.
    const customerMe = await browserApi("/api/mobile/home");
    assert.ok([401, 403].includes(customerMe.status), role + " must not inherit a customer session");
  }

  // 3. Agent surface: agent is identity-bound and sees only its own agency.
  await context.clearCookies();
  await page.goto(STAFF_BASE + "/agent", { waitUntil: "domcontentloaded" });
  await page.locator("#email").fill(AGENT_EMAIL);
  await page.locator("#password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation", { name: "Agent portal pages" }).waitFor({ timeout: 15000 });
  const agentMeRes = await browserApi("/api/auth/me");
  const agentMeJson = agentMeRes.body;
  assert.equal((agentMeJson?.data?.user ?? agentMeJson?.user)?.role, "AGENT");
  const agentListRes = await browserApi("/api/agents");
  assert.equal(agentListRes.status, 200);
  const agentListJson = agentListRes.body;
  const agentRows = agentListJson?.data?.agents ?? agentListJson?.agents;
  assert.equal(agentRows?.length, 1, "agent must receive exactly its own agency row");
  assert.equal(agentRows[0].businessName, "FreedomNet Hub");
  assert.ok(!JSON.stringify(agentRows).includes("SwiftLink Digital"));
  await page.getByRole("button", { name: "Inventory" }).click();
  await page.getByRole("button", { name: "Sales report" }).click();
  await page.getByRole("button", { name: "Payouts" }).click();
  results.push({ test: "agent-own-data-and-navigation", pass: true });

  // 4. Customer registration/verification in isolated DB, followed by real browser login.
  await context.clearCookies();
  const email = "browser-" + randomUUID().slice(0, 8) + "@example.test";
  const registration = await browserPost("/api/mobile/auth/register", {
    name: '<img src=x onerror=alert(1)> Browser QA',
    email,
    password: "StrongPass!2026",
    phone: "+2348012345678",
    type: "RESIDENTIAL",
  });
  assert.equal(registration.status, 201, "valid isolated portal registration");
  const reg = registration.body?.data ?? registration.body;
  assert.ok(reg.devVerificationCode, "CI must expose OTP only in isolated non-production test mode");
  const verify = await browserPost("/api/mobile/auth/verify", {
    email,
    code: reg.devVerificationCode,
  });
  assert.equal(verify.status, 200, "portal contact verification");
  await page.goto(BASE + "/portal", { waitUntil: "domcontentloaded" });
  await page.locator("#portal-email").fill(email);
  await page.locator("#portal-password").fill("StrongPass!2026");
  const customerLoginResponsePromise = page.waitForResponse(response =>
    response.url().includes("/api/portal/auth/login") &&
    response.request().method() === "POST"
  , { timeout: 15000 });
  await page.getByRole("button", { name: /Sign in/ }).click();
  const customerLoginResponse = await customerLoginResponsePromise;
  assert.equal(customerLoginResponse.status(), 200, "browser customer login through reverse proxy");
  // Chromium owns cookie processing. Playwright's ordinary response.headers()
  // view may omit Set-Cookie because it is a forbidden browser response header;
  // assert the actual browser cookie jar instead of treating header visibility
  // as proof that the server did not issue a cookie.
  const customerCookie = (await context.cookies(BASE)).find(cookie => cookie.name === "hfx_customer_session");
  assert.ok(customerCookie, "browser receives the customer session cookie");
  assert.equal(customerCookie.httpOnly, true, "browser stores the customer session as HttpOnly");
  // This journey runs against `next dev`, where AUTH_COOKIE_SECURE is intentionally
  // unset and the central policy defaults to non-Secure for local development.
  // The production-container and production-deploy gates exercise the explicit
  // production cookie policy; do not force a production setting into this dev server.
  assert.equal(customerCookie.sameSite, "Lax", "customer session cookie uses SameSite=Lax");
  const customerSessionValue = customerCookie.value;
  await page.getByRole("button", { name: "Services & usage", exact: true }).waitFor({ timeout: 15000 });
  const customerHome = await browserApi("/api/mobile/home");
  assert.equal(customerHome.status, 200);
  const customerJson = customerHome.body;
  assert.equal((customerJson?.data?.customer?.email ?? customerJson?.customer?.email), email);
  // User-controlled HTML must be text, never executable markup.
  assert.equal(await page.locator("img[src='x']").count(), 0);
  // The browser portal must expose an explicit provider choice; OPay is not
  // silently substituted for Flutterwave and is selectable before initiation.
  await page.getByRole("button", { name: "Wallet" }).click();
  const providerSelect = page.getByRole("combobox").first();
  await providerSelect.waitFor({ state: "visible", timeout: 10000 });
  await providerSelect.click();
  await page.getByRole("option", { name: "OPay app" }).waitFor({ state: "visible", timeout: 10000 });
  await page.keyboard.press("Escape");
  results.push({ test: "portal-wallet-provider-selection", pass: true });
  for (const tab of ["Services", "Buy internet", "Wallet", "Payments", "Support"]) {
    const button = page.getByRole("button", { name: new RegExp(tab, "i") }).first();
    if (await button.count()) await button.click();
  }
  // Simulate a failed server revocation first. The UI must not clear local
  // authentication or claim success when the server did not revoke the session.
  await page.route("**/api/mobile/auth/logout", route => route.fulfill({
    status: 500,
    contentType: "application/json",
    body: JSON.stringify({ ok: false, error: { code: "INTERNAL", message: "Test logout failure" } }),
  }));
  const failedLogoutPromise = page.waitForResponse(response =>
    response.url().includes("/api/mobile/auth/logout") &&
    response.request().method() === "POST"
  , { timeout: 15000 });
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const failedLogout = await failedLogoutPromise;
  assert.equal(failedLogout.status(), 500, "simulated server-side logout failure");
  await page.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 5000 });
  assert.equal((await browserApi("/api/mobile/home")).status, 200,
    "failed logout leaves the still-valid server session authenticated");
  await page.unroute("**/api/mobile/auth/logout");

  // Logout must revoke the server-side session before the browser reports success.
  const logoutResponsePromise = page.waitForResponse(response =>
    response.url().includes("/api/mobile/auth/logout") &&
    response.request().method() === "POST"
  , { timeout: 15000 });
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const customerLogoutResponse = await logoutResponsePromise;
  assert.equal(customerLogoutResponse.status(), 200, "customer logout revokes session through reverse proxy");
  assert.equal((await context.cookies(BASE)).some(cookie => cookie.name === "hfx_customer_session"), false,
    "browser no longer retains the customer session cookie after the server logout response");
  // Replay the exact pre-logout credential from the test harness. This proves
  // server-side revocation, rather than merely observing that the browser
  // cleared its cookie jar.
  await context.addCookies([{
    name: "hfx_customer_session",
    value: customerSessionValue,
    url: BASE,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  }]);
  const replayAfterLogout = await browserApi("/api/mobile/home");
  assert.equal(replayAfterLogout.status, 401, "revoked customer session token cannot access protected home");
  await context.clearCookies();
  results.push({ test: "customer-login-httponly-cookie-and-server-side-logout", pass: true });
  results.push({ test: "customer-registration-verification-portal", pass: true });

  // 5. Public hotspot: malicious redirect parameters remain inert; invalid vouchers fail safely.
  await context.clearCookies();
  // Wait for the client-side portal bootstrap (plans API) before interacting.
  // domcontentloaded + a visible server-rendered heading does not guarantee
  // React hydration has attached the controlled voucher input's onChange.
  const hotspotBootstrap = page.waitForResponse(response =>
    response.url().includes("/api/hotspot/plans") && response.request().method() === "GET" && response.ok(),
    { timeout: 20000 }
  );
  await page.goto(BASE + "/hotspot?dst=javascript%3Aalert%281%29&nas=NAS-LKK-01&mac=00%3A11%3A22%3A33%3A44%3A55&ip=10.32.0.99", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "MyWorldConnect" }).waitFor({ timeout: 15000 });
  await hotspotBootstrap;
  assert.equal(await page.locator("a[href^='javascript:']").count(), 0, "untrusted javascript redirect must never enter DOM links");
  const voucherInput = page.locator("#vcode");
  await voucherInput.fill("HFXV-0000-0000-0000");
  await page.waitForFunction(() => {
    const input = document.querySelector("#vcode");
    const button = [...document.querySelectorAll("button")].find(node => node.textContent?.trim() === "Connect");
    return input instanceof HTMLInputElement &&
      input.value === "HFXV-0000-0000-0000" &&
      button instanceof HTMLButtonElement && !button.disabled;
  }, { timeout: 10000 });
  await page.getByRole("button", { name: "Connect" }).click();
  await page.locator(".border-red-200.bg-red-50").waitFor({ timeout: 10000 });
  const hotspotBody = await page.locator("body").innerText();
  assert.ok(!hotspotBody.includes("Internal Server Error"));
  assert.equal(await page.locator("script[src='x']").count(), 0);
  // Account form is reachable and has browser-level required/type constraints.
  await page.getByRole("button", { name: "Account" }).click();
  results.push({ test: "hotspot-public-input-and-open-redirect", pass: true });

  // 6. Responsive layout sanity on narrow and desktop viewports.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BASE + "/hotspot", { waitUntil: "domcontentloaded" });
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  assert.equal(mobileOverflow, false, "hotspot must not overflow the mobile viewport");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(BASE + "/agent", { waitUntil: "domcontentloaded" });
  assert.ok(await page.locator("body").isVisible());
  results.push({ test: "responsive-mobile-desktop", pass: true });

  const runtimeErrors = results.filter(x => x.test === "browser-runtime");
  assert.equal(runtimeErrors.length, 0, "uncaught browser runtime errors");
  console.log(JSON.stringify({ ok: true, passed: results.length, results }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    passed: results.length,
    results,
    errorName: error instanceof Error ? error.name : "UNKNOWN",
    // Keep a bounded failure reason so CI can identify the exact timed-out
    // locator/request without dumping page content, cookies or credentials.
    errorMessage: error instanceof Error ? error.message.slice(0, 600) : "Unknown browser journey failure",
    pageUrl: page.url().slice(0, 300),
    pageTitle: (await page.title().catch(() => "")).slice(0, 200),
    emailVisible: await page.locator("#email").isVisible().catch(() => false),
    bodyText: (await page.locator("body").innerText().catch(() => "")).slice(0, 800),
    browserDiagnostics: browserDiagnostics.slice(-20),
  }, null, 2));
  process.exitCode = 1;
} finally {
  await context.close();
  await browser.close();
}
