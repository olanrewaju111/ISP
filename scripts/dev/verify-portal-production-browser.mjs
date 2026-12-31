import { chromium } from "playwright";
import assert from "node:assert/strict";

const BASE = "https://portal.int.heedfx.com";
const EMAIL = process.env.PORTAL_SMOKE_EMAIL;
const PASSWORD = process.env.PORTAL_SMOKE_PASSWORD;
if (!EMAIL || !PASSWORD) throw new Error("Production portal smoke identity is not configured");

const browser = await chromium.launch({
  headless: true,
  // The private NPM edge is bound to the infrastructure VLAN address. Keep
  // the browser's URL/SNI/Host at the portal domain while pinning its route.
  args: ["--host-resolver-rules=MAP portal.int.heedfx.com 10.22.32.10"],
});
const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
const page = await context.newPage();
const passed = [];

async function browserApi(path) {
  return page.evaluate(async (url) => {
    const response = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, path);
}

try {
  await page.goto(`${BASE}/portal`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.locator("#portal-email").fill(EMAIL);
  await page.locator("#portal-password").fill(PASSWORD);
  const loginResponsePromise = page.waitForResponse(response =>
    response.url().includes("/api/portal/auth/login") &&
    response.request().method() === "POST"
  , { timeout: 20000 });
  await page.getByRole("button", { name: /Sign in/i }).click();
  const loginResponse = await loginResponsePromise;
  assert.equal(loginResponse.status(), 200, "browser login through the production reverse proxy");
  const setCookie = loginResponse.headers()["set-cookie"] ?? "";
  assert.match(setCookie, /hfx_customer_session=/, "customer session cookie issued");
  assert.match(setCookie.toLowerCase(), /httponly/, "customer cookie is HttpOnly");
  const sessionCookie = (await context.cookies(BASE)).find(cookie => cookie.name === "hfx_customer_session");
  assert.ok(sessionCookie?.httpOnly, "browser stores HttpOnly customer session");
  assert.ok(sessionCookie.value, "customer session value exists");
  passed.push("browser-login-through-production-proxy");
  passed.push("httponly-customer-session-cookie");

  await page.getByRole("button", { name: "Services & usage", exact: true }).waitFor({ timeout: 20000 });
  const home = await browserApi("/api/mobile/home");
  assert.equal(home.status, 200, "authenticated home endpoint");
  assert.equal(home.body?.ok, true);
  const services = await browserApi("/api/mobile/services");
  assert.equal(services.status, 200, "authenticated services endpoint");
  assert.equal(services.body?.ok, true);
  assert.ok((services.body?.data?.services ?? []).length > 0, "smoke identity has a service line");
  const products = await browserApi("/api/mobile/products");
  assert.equal(products.status, 200, "authenticated products endpoint");
  assert.equal(products.body?.ok, true);
  assert.ok((products.body?.data?.products ?? []).length > 0, "product catalogue is available");
  passed.push("authenticated-home-services-products");

  await page.getByRole("button", { name: "Buy internet", exact: true }).click();
  await page.getByPlaceholder("Enter your voucher code").waitFor({ state: "visible", timeout: 20000 });
  await page.getByRole("button", { name: "Redeem voucher", exact: true }).waitFor({ state: "visible", timeout: 20000 });
  passed.push("voucher-redemption-panel-and-catalogue-load");

  // Prove the UI stays authenticated if the server cannot revoke a session.
  await page.route("**/api/mobile/auth/logout", route => route.fulfill({
    status: 500,
    contentType: "application/json",
    body: JSON.stringify({ ok: false, error: { code: "INTERNAL", message: "Test logout failure" } }),
  }));
  const failedLogoutPromise = page.waitForResponse(response =>
    response.url().includes("/api/mobile/auth/logout") &&
    response.request().method() === "POST"
  , { timeout: 20000 });
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const failedLogout = await failedLogoutPromise;
  assert.equal(failedLogout.status(), 500, "simulated failed server-side revocation");
  await page.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 5000 });
  assert.equal((await browserApi("/api/mobile/home")).status, 200,
    "failed logout leaves the current customer session authenticated");
  await page.unroute("**/api/mobile/auth/logout");
  passed.push("failed-logout-does-not-falsely-clear-session");

  const logoutResponsePromise = page.waitForResponse(response =>
    response.url().includes("/api/mobile/auth/logout") &&
    response.request().method() === "POST"
  , { timeout: 20000 });
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const logoutResponse = await logoutResponsePromise;
  assert.equal(logoutResponse.status(), 200, "browser logout through production reverse proxy");
  assert.match((logoutResponse.headers()["set-cookie"] ?? "").toLowerCase(), /max-age=0/, "logout clears cookie");
  assert.equal(
    (await context.cookies(BASE)).some(cookie => cookie.name === "hfx_customer_session"),
    false,
    "browser cookie jar is cleared after logout",
  );
  passed.push("browser-logout-and-cookie-clearing");

  // Reinsert the exact old cookie only from the test harness. A 401 proves
  // server-side revocation; a browser cookie-jar clear alone is insufficient.
  await context.addCookies([{
    name: "hfx_customer_session",
    value: sessionCookie.value,
    url: BASE,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  }]);
  const replay = await browserApi("/api/mobile/home");
  assert.equal(replay.status, 401, "server rejects the exact pre-logout session credential");
  passed.push("server-side-session-revocation");

  console.log(JSON.stringify({ ok: true, passed }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    passed,
    errorName: error instanceof Error ? error.name : "UNKNOWN",
    errorMessage: error instanceof Error ? error.message : "Browser smoke failed",
  }, null, 2));
  process.exitCode = 1;
} finally {
  await context.close();
  await browser.close();
}
