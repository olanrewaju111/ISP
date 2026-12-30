// Live verification — BR-044 OTP delivery via Commtunnel (Runbook §28).
// Drives the REAL lib orchestration (registerCustomerIdentity → dispatchOtp →
// Commtunnel adapter → Notification/audit rows → verifyContactCode) against the
// lab SQLite DB, with a stub Commtunnel gateway capturing the wire requests.
// Proves:
//   1. register dispatches WHATSAPP + EMAIL legs; both accepted; recipients MASKED
//      in the response; the raw phone/email never appears outside the stub payload
//   2. the wire: Bearer auth, WhatsApp payload carries the code to the raw phone,
//      email payload carries subject+body to the raw email
//   3. REDACTION: Notification rows, audit rows and the SystemSetting code row are
//      all code-free; the code row is hashed at rest (h1: format)
//   4. HMAC-at-rest verification: wrong code rejected (+attempt bump),
//      right code verifies and deletes the row; LEGACY plaintext rows still verify
//   5. anti-enumeration: unknown email → silent { code: null, delivery: [] }
//   6. password-reset dispatch: WhatsApp leg uses the portal/customer phone on file
//   7. per-recipient BUDGETS: the 4th WhatsApp send to one phone inside an hour is
//      refused without a provider call (cost-bombing backstop)
//   8. unconfigured provider → honest FAILED legs ("not configured"), no throw
//   9. notification engine WHATSAPP channel routes through Commtunnel
// Usage: bun scripts/dev/verify-otp-delivery.ts
import { PrismaClient } from "../../src/lib/prisma-client";
import { randomBytes } from "node:crypto";
import { registerCustomerIdentity, verifyContactCode, requestPasswordReset, resetPassword, verifyCustomerPassword, loginCustomer, customerFromToken, otpEchoEnabled } from "../../src/lib/customer-auth";
import { dispatchOtp } from "../../src/lib/otp-delivery";
import { sendNotification } from "../../src/lib/notifications";
import { resetRateLimiter } from "../../src/lib/rate-limit";
import { codeDigestHmac, maskPhone, maskEmail } from "../../src/lib/otp";

const db = new PrismaClient();
const ts = Date.now().toString(36);
const EMAIL = `otp-live-${ts}@heedfx.ng`;
const EMAIL_UNKNOWN = `otp-unknown-${ts}@heedfx.ng`;
const PHONE = "+2348012345678";
const OTP_PEPPER = process.env.HFX_PORTAL_OTP_PEPPER || "local-otp-integration-pepper-2026-with-32-bytes";
process.env.HFX_PORTAL_OTP_PEPPER = OTP_PEPPER;

let failures = 0;
function banner(t: string) { console.log(`\n== ${t}`); }
function check(label: string, ok: boolean, extra?: string) {
  if (ok) console.log(`  PASS  ${label}`);
  else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); }
}

// ---------------------------------------------------------------- stub gateway
const captured: { path: string; auth: string | null; body: Record<string, unknown> }[] = [];
const stub = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const bodyText = req.text ? null : null; // placeholder to satisfy types in older bun
    return req.text().then((text) => {
      captured.push({ path: url.pathname, auth: req.headers.get("authorization"), body: JSON.parse(text || "{}") });
      const status = url.pathname.includes("/emails/") ? 202 : 201;
      return Response.json({ id: `stub-${captured.length}`, status: "QUEUED" }, { status });
    });
  },
});
process.env.COMMTUNNEL_API_KEY = `stub-key-${randomBytes(8).toString("hex")}`;
process.env.COMMTUNNEL_API_BASE = `http://127.0.0.1:${stub.port}`;
// paths stay at their defaults — the stub accepts anything

const CODE_IN_FLIGHT = new Map<string, string>(); // email → code (issue-time echo, dev parity)
const testCorrelationIds: string[] = [];
function trackedCorrelationId(label: string): string {
  const id = `otp-test-${label}-${ts}-${testCorrelationIds.length + 1}`;
  testCorrelationIds.push(id);
  return id;
}

async function cleanup() {
  const accounts = await db.customerAccount.findMany({ where: { customer: { email: EMAIL } }, select: { id: true } });
  const ids = accounts.map((a) => a.id);
  await db.notification.deleteMany({ where: { customerAccountId: { in: ids } } });
  if (testCorrelationIds.length) {
    await db.auditLog.deleteMany({ where: { source: "otp_delivery", correlationId: { in: testCorrelationIds } } });
  }
  await db.auditLog.deleteMany({ where: { entityId: { in: ids }, action: { startsWith: "OTP_" } } });
  await db.systemSetting.deleteMany({ where: { key: { contains: EMAIL } } });
  await db.wallet.deleteMany({ where: { customerAccountId: { in: ids } } });
  await db.customerSession.deleteMany({ where: { portalUser: { email: EMAIL } } });
  await db.customerPortalUser.deleteMany({ where: { email: EMAIL } });
  await db.customerAccount.deleteMany({ where: { id: { in: ids } } });
  await db.customer.deleteMany({ where: { email: EMAIL } });
}

try {
  resetRateLimiter();
  await cleanup();

  // ---------------------------------------------- 1+2+3. registration dispatch
  banner("1. registration dispatches WhatsApp + email via Commtunnel (masked response)");
  const reg = await registerCustomerIdentity({
    name: "OTP Live Verify", email: EMAIL, password: "liveverify123", phone: PHONE, type: "RESIDENTIAL",
  });
  const wa = reg.delivery.find((d) => d.channel === "WHATSAPP");
  const em = reg.delivery.find((d) => d.channel === "EMAIL");
  check("WhatsApp leg accepted", wa?.sent === true, JSON.stringify(wa));
  check("WhatsApp recipient masked (never raw)", wa?.to === maskPhone(PHONE), wa?.to);
  check("email leg accepted", em?.sent === true, JSON.stringify(em));
  check("email recipient masked (never raw)", em?.to === maskEmail(EMAIL), em?.to);
  check("delivery summary carries no code anywhere", !JSON.stringify(reg.delivery).includes(reg.verifyCode));
  check("dev echo gate is on in this lab run (issue-time echo contract)", otpEchoEnabled());
  let duplicateStatus = 0;
  try {
    await registerCustomerIdentity({ name: "Duplicate OTP Live Verify", email: EMAIL, password: "anotherpassword123", phone: PHONE, type: "RESIDENTIAL" });
  } catch (error) {
    duplicateStatus = Number((error as { status?: number }).status ?? 0);
  }
  check("duplicate email registration returns 409", duplicateStatus === 409, String(duplicateStatus));
  const duplicateCounts = await Promise.all([
    db.customer.count({ where: { email: EMAIL } }),
    db.customerAccount.count({ where: { customer: { email: EMAIL } } }),
    db.customerPortalUser.count({ where: { email: EMAIL } }),
    db.wallet.count({ where: { account: { customer: { email: EMAIL } } } }),
  ]);
  check("duplicate registration creates no partial customer/account/portal/wallet rows", duplicateCounts.every((count) => count === 1), JSON.stringify(duplicateCounts));

  banner("2. the wire — public API endpoints, bearer auth, recipients and code in body/text only");
  const waWire = captured.find((c) => c.path.includes("whatsapp"));
  const emWire = captured.find((c) => c.path.includes("email"));
  check("WhatsApp: public API endpoint", waWire?.path === "/v1/public/whatsapp/send", waWire?.path);
  check("WhatsApp: Bearer key present", waWire?.auth === `Bearer ${process.env.COMMTUNNEL_API_KEY}`);
  check("WhatsApp: raw phone as recipient", waWire?.body.to === PHONE, JSON.stringify(waWire?.body.to));
  check("WhatsApp: body carries the code", String(waWire?.body.body ?? "").includes(reg.verifyCode));
  check("WhatsApp: opaque idempotency key present", typeof waWire?.body.idempotencyKey === "string" && String(waWire.body.idempotencyKey).length === 64 && !String(waWire.body.idempotencyKey).includes(reg.verifyCode));
  check("email: public API endpoint", emWire?.path === "/v1/public/emails/send", emWire?.path);
  check("email: sender present", typeof emWire?.body.from === "string" && String(emWire.body.from).includes("@"));
  check("email: opaque idempotency key present", typeof emWire?.body.idempotencyKey === "string" && String(emWire.body.idempotencyKey).length === 64 && !String(emWire.body.idempotencyKey).includes(reg.verifyCode));
  check("email: raw email as recipient", emWire?.body.to === EMAIL, JSON.stringify(emWire?.body.to));
  check("email: subject present", String(emWire?.body.subject ?? "").length > 0);
  check("email: body carries the code", String(emWire?.body.text ?? "").includes(reg.verifyCode));

  banner("3. redaction — no code, no raw contact, in ANY human-readable row");
  const registerCodeKey = `portal_verify:register:${EMAIL}`;
  const codeAtRest = await db.systemSetting.findUnique({ where: { key: registerCodeKey } });
  check("code row stored as keyed HMAC (h2:<hmac>:...)", !!codeAtRest && codeAtRest.value.startsWith(`h2:${codeDigestHmac(reg.verifyCode, OTP_PEPPER)}`), codeAtRest?.value?.slice(0, 20));
  check("code row contains no plaintext code", !codeAtRest?.value.includes(reg.verifyCode));
  const inbox = await db.notification.findMany({ where: { customerAccountId: reg.accountId } });
  check("one inbox row per leg (WHATSAPP+EMAIL)", inbox.length === 2 && inbox.every((n) => n.channel === "WHATSAPP" || n.channel === "EMAIL"), `${inbox.length} rows`);
  check("inbox rows SENT and code-free", inbox.every((n) => n.status === "SENT" && !n.body.includes(reg.verifyCode) && !n.title.includes(reg.verifyCode)));
  check("inbox rows mask the recipient", inbox.every((n) => !n.body.includes(PHONE) && !n.body.includes(EMAIL)));
  const audits = await db.auditLog.findMany({ where: { entityId: reg.accountId, action: { startsWith: "OTP_" } } });
  check("OTP audit rows recorded for both legs", audits.length === 2, `${audits.length} rows`);
  check("OTP audit metadata uses generic actor identity and correlation IDs", audits.every((a) => a.actorName === "Customer" && !!a.correlationId));
  check("audit rows: no code, no raw contact anywhere; each leg masked", audits.every((a) => {
    const j = a.afterJson ?? "";
    return !j.includes(reg.verifyCode) && !j.includes(PHONE) && !j.includes(EMAIL)
      && (j.includes(maskPhone(PHONE)) || j.includes(maskEmail(EMAIL)))
      && a.actorName !== EMAIL && a.entityId !== EMAIL;
  }), JSON.stringify(audits.map((a) => a.afterJson)));

  banner("4. HMAC-at-rest verification, purpose isolation, atomic one-time use (+ legacy compatibility)");
  let registrationCodeRejectedForReset = false;
  try { await resetPassword(EMAIL, reg.verifyCode, "registration-code-must-not-reset"); } catch { registrationCodeRejectedForReset = true; }
  check("registration OTP cannot reset an account password", registrationCodeRejectedForReset);
  check("registration OTP remains available after wrong-purpose use", await db.systemSetting.findUnique({ where: { key: registerCodeKey } }) !== null);
  let threw = false;
  try { await verifyContactCode(EMAIL, "000000"); } catch { threw = true; }
  check("wrong code rejected", threw);
  const afterFail = await db.systemSetting.findUnique({ where: { key: registerCodeKey } });
  check("failed guess bumps the attempt counter, HMAC intact", !!afterFail && afterFail.value.endsWith(":1") && afterFail.value.startsWith(`h2:${codeDigestHmac(reg.verifyCode, OTP_PEPPER)}`), afterFail?.value?.slice(0, 30));
  const concurrentVerification = await Promise.allSettled([
    verifyContactCode(EMAIL, reg.verifyCode),
    verifyContactCode(EMAIL, reg.verifyCode),
  ]);
  check("contact-verification OTP succeeds exactly once under concurrency", concurrentVerification.filter((x) => x.status === "fulfilled").length === 1 && concurrentVerification.filter((x) => x.status === "rejected").length === 1, JSON.stringify(concurrentVerification.map((x) => x.status)));
  const afterOk = await db.systemSetting.findUnique({ where: { key: registerCodeKey } });
  check("successful contact verification consumes the OTP row", afterOk === null);
  // legacy compatibility against a REAL account: plant a pre-BR-044 plaintext
  // row for the same email (deploy-window rows) and verify through it
  await db.systemSetting.create({ data: { key: `portal_verify:${EMAIL}`, value: `246810:${Date.now() + 600000}:0`, category: "PORTAL", label: "legacy" } });
  let ambiguousLegacyResetRejected = false;
  try { await resetPassword(EMAIL, "246810", "ambiguous-legacy-reset"); } catch { ambiguousLegacyResetRejected = true; }
  check("ambiguous legacy OTP is never accepted as password-reset proof", ambiguousLegacyResetRejected);
  await verifyContactCode(EMAIL, "246810"); // legacy registration verification remains supported
  const legacyGone = await db.systemSetting.findUnique({ where: { key: `portal_verify:${EMAIL}` } });
  check("legacy plaintext row still verifies for contact (normalised on read)", legacyGone === null);

  banner("5. anti-enumeration — unknown email stays silent");
  const ghost = await requestPasswordReset(EMAIL_UNKNOWN);
  check("unknown email → code null, delivery empty", ghost.code === null && ghost.delivery.length === 0);

  banner("6. password-reset dispatch reaches the phone on file");
  const reset = await requestPasswordReset(EMAIL);
  check("reset code issued at call time (for dev echo only)", typeof reset.code === "string" && /^\d{6}$/.test(reset.code));
  check("reset legs: WhatsApp + email both accepted", reset.delivery.every((d) => d.sent));
  const waResetWire = captured.filter((c) => c.path.includes("whatsapp")).at(-1);
  check("reset WhatsApp payload reached the raw phone", waResetWire?.body.to === PHONE);
  const resetKey = `portal_verify:reset:${EMAIL}`;
  const resetRow = await db.systemSetting.findUnique({ where: { key: resetKey } });
  check("password-reset OTP uses a separate HMAC-protected slot", !!resetRow && resetRow.value.startsWith("h2:"));
  let resetCodeRejectedForContactVerify = false;
  try { await verifyContactCode(EMAIL, reset.code!); } catch { resetCodeRejectedForContactVerify = true; }
  check("password-reset OTP cannot be replayed as registration verification", resetCodeRejectedForContactVerify);
  const concurrent = await Promise.allSettled([
    resetPassword(EMAIL, reset.code!, "concurrent-reset-one"),
    resetPassword(EMAIL, reset.code!, "concurrent-reset-two"),
  ]);
  check("one-time reset OTP succeeds exactly once under concurrency", concurrent.filter((x) => x.status === "fulfilled").length === 1 && concurrent.filter((x) => x.status === "rejected").length === 1, JSON.stringify(concurrent.map((x) => x.status)));
  const finalPortalUser = await db.customerPortalUser.findUnique({ where: { email: EMAIL } });
  const firstResetPasswordMatches = !!finalPortalUser
    && await verifyCustomerPassword("concurrent-reset-one", finalPortalUser.passwordHash);
  const secondResetPasswordMatches = !!finalPortalUser
    && await verifyCustomerPassword("concurrent-reset-two", finalPortalUser.passwordHash);
  check("only the winning password reset is persisted", firstResetPasswordMatches !== secondResetPasswordMatches);
  check("successful password reset consumes the reset OTP", await db.systemSetting.findUnique({ where: { key: resetKey } }) === null);
  const winnerPassword = firstResetPasswordMatches ? "concurrent-reset-one" : "concurrent-reset-two";
  const raceReset = await requestPasswordReset(EMAIL);
  const loginResetRace = await Promise.allSettled([
    loginCustomer(EMAIL, winnerPassword, "concurrent-reset-device", "203.0.113.44"),
    resetPassword(EMAIL, raceReset.code!, "password-reset-race-winner"),
  ]);
  const racedLogin = loginResetRace[0].status === "fulfilled" ? loginResetRace[0].value : null;
  const afterLoginResetRace = await db.customerPortalUser.findUnique({ where: { email: EMAIL } });
  const racedSessionContext = racedLogin ? await customerFromToken(racedLogin.token) : null;
  const remainingSessions = afterLoginResetRace
    ? await db.customerSession.count({ where: { portalUserId: afterLoginResetRace.id, revokedAt: null, expiresAt: { gt: new Date() } } })
    : -1;
  check("login racing password reset cannot leave an authenticated session behind",
    !!afterLoginResetRace && !racedSessionContext && remainingSessions === 0,
    JSON.stringify(loginResetRace.map((x) => x.status)));
  const resetPasswordMatchesAfterRace = !!afterLoginResetRace
    && await verifyCustomerPassword("password-reset-race-winner", afterLoginResetRace.passwordHash);
  const stalePasswordMatchesAfterRace = !!afterLoginResetRace
    && await verifyCustomerPassword(winnerPassword, afterLoginResetRace.passwordHash);
  check("password reset wins over any stale-password login race",
    resetPasswordMatchesAfterRace && !stalePasswordMatchesAfterRace);

  banner("7. per-recipient budget — 4th WhatsApp send inside an hour is refused, no provider call");
  resetRateLimiter(); // fresh budget window for this stage
  const before = captured.length;
  let blockedDetail = "";
  for (let i = 0; i < 4; i++) {
    const r = await dispatchOtp({ purpose: "CONTACT_VERIFY", email: EMAIL, phone: PHONE, code: `${100000 + i}`, correlationId: trackedCorrelationId("budget") });
    if (i === 3) blockedDetail = r.find((d) => d.channel === "WHATSAPP")?.detail ?? "";
  }
  check("4th WhatsApp leg blocked by recipient budget", blockedDetail.includes("temporarily unavailable"), blockedDetail);
  // 3 WhatsApp passes + 4 email passes reach the stub; the blocked 4th WhatsApp leg makes NO call
  check("no provider call was made for the blocked leg", captured.length - before === 7, `${captured.length - before} calls (3 WhatsApp + 4 email legs)`);

  banner("8. unconfigured provider — honest FAILED legs, never a throw");
  resetRateLimiter(); // isolate from stage 7's budget window — this stage tests the provider gap, not budgets
  const realKey = process.env.COMMTUNNEL_API_KEY;
  process.env.COMMTUNNEL_API_KEY = "";
  const r2 = await dispatchOtp({ purpose: "CONTACT_VERIFY", email: EMAIL, phone: PHONE, code: "999999", correlationId: trackedCorrelationId("unconfigured") });
  process.env.COMMTUNNEL_API_KEY = realKey;
  check("both legs FAILED with the named gap", r2.every((d) => !d.sent && d.detail.includes("not configured")), JSON.stringify(r2.map((d) => d.detail)));

  banner("9. notification engine WHATSAPP channel routes through Commtunnel");
  resetRateLimiter();
  const before9 = captured.length;
  const sn = await sendNotification({
    audienceType: "CUSTOMER", customerAccountId: reg.accountId,
    title: "Renewal reminder", body: "Your plan renews tomorrow.", channels: ["WHATSAPP"],
  });
  const waDisp = sn.dispatched.find((d) => d.channel === "WHATSAPP");
  check("WHATSAPP channel accepted by the stub gateway", waDisp?.sent === true, JSON.stringify(waDisp));
  const wa9 = captured.slice(before9).find((c) => c.path.includes("whatsapp"));
  check("engine payload carried the notification text", String(wa9?.body.body ?? "").includes("renews tomorrow"));
  const engineRow = await db.notification.findFirst({ where: { customerAccountId: reg.accountId, channel: "WHATSAPP", title: "Renewal reminder" } });
  check("engine WHATSAPP dispatch row recorded", engineRow?.status === "SENT");
} catch (err) {
  failures += 1;
  console.log(`\nUNEXPECTED FAILURE: ${err instanceof Error ? err.stack : err}`);
} finally {
  await cleanup();
  stub.stop(true);
}

console.log(failures === 0 ? "\nALL CHECKS PASS — BR-044 OTP delivery verified live" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
