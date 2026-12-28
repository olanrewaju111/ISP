// Customer self-service identity — Phase 4 mobile app (UI-UX §6, FR-CUS-004/010).
// A credential space fully separate from staff users; every /api/mobile/* route
// resolves the caller through requireCustomer() and can only ever touch the
// customer's own account (FR-CUS-010).
import { db } from "@/lib/db";
import { randomBytes, createHash, createHmac, scrypt, timingSafeEqual, randomInt } from "node:crypto";
import { NextRequest } from "next/server";
import { ApiError, assertBrowserMutationOrigin } from "@/lib/api";
import { codeDigest, codeDigestHmac, OTP_TTL_MINUTES, parseStoredCodeValue, storedCodeValueHmac } from "@/lib/otp";
import { dispatchOtp, type OtpDeliveryAttempt } from "@/lib/otp-delivery";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { bearerTokenFromHeader } from "@/lib/logout-policy";
import { CUSTOMER_SESSION_CAP, isSessionExpired, pickSessionEvictions } from "@/lib/session-policy";
import { maxNumericSuffix } from "@/lib/sequence";
import type { Customer, CustomerAccount, CustomerPortalUser } from "@/lib/prisma-client";

const scryptAsync = (password: string, salt: string, keylen: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });

export const CUSTOMER_COOKIE = "hfx_customer_session";
const SESSION_MIN = 60 * 24 * 14; // customer apps get long-lived sessions

/** OTP echo gate — dev convenience only; production delivers codes over WhatsApp/email via Commtunnel (BR-044). */
export function otpEchoEnabled(): boolean {
  if (process.env.HFX_EXPOSE_OTP_IN_RESPONSE === "1") return true;
  if (process.env.HFX_EXPOSE_OTP_IN_RESPONSE === "0") return false;
  return process.env.NODE_ENV !== "production"; // secure default in production
}

export type CustomerContext = {
  sessionId: string; // BR-045 self-service: the caller's own session row (device list, revoke-others)
  portalUser: CustomerPortalUser;
  account: CustomerAccount & { customer: Customer };
};

/** v2 format: `cfx2:<salt-hex>:<scrypt-hex>` — salted customer-portal hash. */
export async function hashCustomerPassword(pw: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const hash = (await scryptAsync(pw, salt, 32)).toString("hex");
  return `cfx2:${salt}:${hash}`;
}

/**
 * Constant-time verification across hash generations (customer portal):
 *  - `cfx2:` scrypt (current)
 *  - legacy: bare 64-hex sha256 digest of `hfx-portal:<pw>`
 */
export async function verifyCustomerPassword(pw: string, stored: string): Promise<boolean> {
  try {
    if (stored.startsWith("cfx2:")) {
      const [, salt, hash] = stored.split(":");
      if (!salt || !hash) return false;
      if (!/^[a-f0-9]{32}$/i.test(salt ?? "") || !/^[a-f0-9]{64}$/i.test(hash ?? "")) return false;
      const given = await scryptAsync(pw, salt, 32);
      const expect = Buffer.from(hash, "hex");
      return given.length === expect.length && timingSafeEqual(given, expect);
    }
    const given = createHash("sha256").update(`hfx-portal:${pw}`).digest("hex");
    const a = Buffer.from(given);
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function isLegacyCustomerHash(stored: string): boolean {
  return /^[0-9a-f]{64}$/i.test(stored);
}

export function newVerifyCode(): string {
  // CSPRNG — Math.random() (xorshift128+) is state-recoverable from a few observed
  // outputs, which combined with the dev OTP echo makes codes predictable.
  return String(randomInt(100000, 1000000));
}

function portalOtpPepper(): string {
  const configured = process.env.HFX_PORTAL_OTP_PEPPER || process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || "";
  if (configured.length >= 32) return configured;
  if (process.env.NODE_ENV !== "production") return "myworldconnect-local-test-otp-pepper-v2";
  throw new ApiError("CONFIGURATION", "Portal verification is temporarily unavailable", 503);
}

const VERIFY_MAX_ATTEMPTS = 5;
const VERIFY_TTL_MS = OTP_TTL_MINUTES * 60000; // single source of truth with the message copy

/**
 * Purpose-scoped OTP storage keys (sweep round 3): registration codes and
 * password-reset codes used to share ONE slot per email, so requesting a reset
 * silently invalidated a pending registration code (and vice versa). Keys are
 * now scoped by purpose; legacy plaintext-era rows (unscoped key) stay readable
 * for one TTL via the fallback in readVerifyCode.
 */
export type VerifyPurpose = "register" | "reset";

function verifyKey(email: string, purpose: VerifyPurpose): string {
  return `portal_verify:${purpose}:${email.toLowerCase()}`;
}

async function storeVerifyCode(email: string, code: string, purpose: VerifyPurpose): Promise<void> {
  const key = verifyKey(email, purpose);
  // h2 uses a keyed digest: a database-only disclosure cannot brute-force the
  // one-million-value OTP space without the application secret.
  const value = storedCodeValueHmac(codeDigestHmac(code, portalOtpPepper()), Date.now() + VERIFY_TTL_MS);
  await db.systemSetting.upsert({
    where: { key },
    create: { key, value, category: "PORTAL", label: "Contact verification code" },
    update: { value },
  });
}

type StoredVerifyCode = {
  digest: string;
  attempts: number;
  scheme: "h2" | "h1" | "legacy";
  storageKey: string;
  storageValue: string;
};

async function readVerifyCode(email: string, purpose: VerifyPurpose, allowLegacyFallback = true): Promise<StoredVerifyCode | null> {
  const row = await db.systemSetting.findUnique({ where: { key: verifyKey(email, purpose) } });
  if (row) {
    const parsed = parseStoredCodeValue(row.value);
    if (parsed && !parsed.expired) {
      return { digest: parsed.digest, attempts: parsed.attempts, scheme: parsed.scheme, storageKey: row.key, storageValue: row.value };
    }
    return null;
  }
  // Legacy fallback is allowed only for contact verification. Old shared slots
  // did not record purpose, so they must never be accepted as password-reset proof.
  if (!allowLegacyFallback) return null;
  const legacy = await db.systemSetting.findUnique({ where: { key: `portal_verify:${email.toLowerCase()}` } });
  if (!legacy) return null;
  const parsed = parseStoredCodeValue(legacy.value);
  if (!parsed || parsed.expired) return null;
  return { digest: parsed.digest, attempts: parsed.attempts, scheme: parsed.scheme, storageKey: legacy.key, storageValue: legacy.value };
}

/** Timing-safe comparison of the presented code against the stored digest. */
function codeMatches(given: string, stored: { digest: string; scheme: "h2" | "h1" | "legacy" }): boolean {
  const digest = stored.scheme === "h2"
    ? createHmac("sha256", portalOtpPepper()).update(`myworldconnect:portal-otp:v2:${given.trim()}`).digest()
    : createHash("sha256").update(given.trim()).digest();
  const expected = Buffer.from(stored.digest, "hex");
  return digest.length === expected.length && timingSafeEqual(digest, expected);
}

/** Record a failed guess; locks the code out once the attempt budget is exhausted. */
async function recordVerifyFailure(email: string, purpose: VerifyPurpose, storageKey = verifyKey(email, purpose)): Promise<void> {
  const key = storageKey;
  // Compare-and-swap the complete serialized value. Concurrent wrong guesses
  // cannot overwrite one another's increment or evade the attempt ceiling.
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await db.systemSetting.findUnique({ where: { key } });
    if (!row) return;
    const parsed = parseStoredCodeValue(row.value);
    if (!parsed || parsed.expired) return;
    const nextAttempts = parsed.attempts + 1;
    if (nextAttempts >= VERIFY_MAX_ATTEMPTS) {
      const deleted = await db.systemSetting.deleteMany({ where: { key, value: row.value } });
      if (deleted.count === 1) return;
      continue;
    }
    const idx = row.value.lastIndexOf(":");
    if (idx < 0) return;
    const updated = await db.systemSetting.updateMany({
      where: { key, value: row.value },
      data: { value: `${row.value.slice(0, idx + 1)}${nextAttempts}` },
    });
    if (updated.count === 1) return;
  }
  throw new ApiError("CONFLICT", "Verification attempt could not be recorded; retry", 409);
}

/**
 * FR-CUS-001/002/004: self-registration creates Customer + CustomerAccount + Wallet
 * and a portal identity. BR-044: the verification code is dispatched to the
 * customer's own contacts via Commtunnel (WhatsApp when a phone is on file, email
 * always) and returned here ONLY for the dev echo gate (otpEchoEnabled) —
 * production responses carry the masked delivery summary instead.
 */
export async function registerCustomerIdentity(opts: {
  name: string;
  email: string;
  password: string;
  phone?: string;
  area?: string;
  address?: string;
  type?: string;
}): Promise<{ accountId: string; accountNumber: string; verifyCode: string; delivery: OtpDeliveryAttempt[] }> {
  const email = opts.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError("VALIDATION", "A valid email is required");
  if (opts.password.length < 8) throw new ApiError("VALIDATION", "Password must be at least 8 characters");
  if (opts.password.length > 128) throw new ApiError("VALIDATION", "Password must be at most 128 characters");
  const CUSTOMER_TYPES = ["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY", "HOTSPOT"] as const;
  const type = String(opts.type ?? "RESIDENTIAL").toUpperCase();
  if (!CUSTOMER_TYPES.includes(type as (typeof CUSTOMER_TYPES)[number])) {
    throw new ApiError("VALIDATION", `type must be one of ${CUSTOMER_TYPES.join(", ")}`);
  }
  // Length caps — a multi-megabyte identity field previously stored verbatim
  // (DB bloat + downstream UI breakage) while other routes slice their inputs.
  const name = opts.name.trim().slice(0, 120) || "Unnamed Customer";
  const phone = opts.phone?.trim().slice(0, 30) || undefined;
  const address = opts.address?.trim().slice(0, 200) || undefined;
  const area = opts.area?.trim().slice(0, 60) || undefined;
  const existing = await db.customerPortalUser.findUnique({ where: { email } });
  if (existing) throw new ApiError("VALIDATION", "An account with this email already exists", 409);

  // Sequence derivation (functional deepening): count()+1 collides once customers
  // are ever deleted (the count drops below the highest issued suffix). Derive the
  // next sequence from the highest issued NUMERIC suffix instead, and retry through
  // P2002 races. Special codes sort above digits lexicographically (§21 introduced
  // HFX-C-HOTSPOT, which made parseInt("HOTSPOT") NaN and reset every new
  // registration to seq 1 → five collisions → 503), so the scan skips any
  // non-numeric suffix. Customer + account + wallet are created atomically —
  // no half-provisioned identities on a retry.
  let created: { customer: { id: string }; account: { id: string; accountNumber: string }; portalUser: CustomerPortalUser } | null = null;
  for (let attempt = 0; attempt < 5 && !created; attempt++) {
    // §43: prefix-scoped scan + maxNumericSuffix — one more non-numeric
    // HFX-C- sibling in the old take-12 window (HFX-C-HOTSPOT is already at
    // the top) would starve it to a seq-reset 503; see src/lib/sequence.ts.
    const recent = await db.customer.findMany({
      where: { code: { startsWith: "HFX-C-" } },
      select: { code: true },
    });
    const lastSeq = maxNumericSuffix(recent, "HFX-C-");
    const seq = lastSeq + 1 + attempt;
    try {
      created = await db.$transaction(async (tx) => {
        const customer = await tx.customer.create({
          data: {
            code: `HFX-C-${String(seq).padStart(4, "0")}`,
            name,
            type,
            email,
            phone: phone ?? null,
            address: address ?? null,
            area: area ?? null,
            notes: "Self-registered via customer mobile app",
          },
          select: { id: true },
        });
        const account = await tx.customerAccount.create({
          data: { accountNumber: `HFX-A-${String(seq).padStart(4, "0")}`, customerId: customer.id },
          select: { id: true, accountNumber: true },
        });
        await tx.wallet.create({ data: { customerAccountId: account.id } }); // FR-WAL-001 prepaid wallet
        const portalUser = await tx.customerPortalUser.create({
          data: {
            email,
            phone: phone ?? null,
            passwordHash: await hashCustomerPassword(opts.password),
            customerAccountId: account.id,
          },
        });
        return { customer, account, portalUser };
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") {
        // A simultaneous registration may have claimed this email. Distinguish
        // that case from a customer/account sequence collision so it returns 409.
        const duplicateEmail = await db.customerPortalUser.findUnique({ where: { email }, select: { id: true } });
        if (duplicateEmail) throw new ApiError("VALIDATION", "An account with this email already exists", 409);
        continue;
      }
      throw err;
    }
  }
  if (!created) throw new ApiError("VALIDATION", "Could not allocate a customer code, please retry", 503);
  const { customer, account, portalUser } = created;

  const verifyCode = newVerifyCode();
  await storeVerifyCode(email, verifyCode, "register");
  // BR-044 — the code actually leaves the server now. Dispatch runs AFTER the
  // identity is durable: a messaging outage degrades delivery (the response
  // reports it honestly), it never un-creates the account.
  const delivery = await dispatchOtp({ purpose: "REGISTER", email, phone, code: verifyCode, customerAccountId: account.id });
  await db.auditLog.create({
    data: {
      actorType: "CUSTOMER",
      actorId: null, // AuditLog.actorId is an FK to staff User; customers stay name-identified
      actorName: email,
      action: "PORTAL_REGISTER",
      entityType: "CustomerPortalUser",
      entityId: portalUser.id,
      afterJson: JSON.stringify({ accountNumber: account.accountNumber }),
      source: "customer_app",
    },
  });
  return { accountId: account.id, accountNumber: account.accountNumber, verifyCode, delivery };
}

/** FR-IAM-001-equivalent for the customer app; records the security event (FR-IAM-005).
 *  BR-045: minting a session also trims the account to the newest
 *  CUSTOMER_SESSION_CAP live sessions (oldest-wins); the count is returned so
 *  the login response can say honestly which devices were signed out. */
export async function loginCustomer(email: string, password: string, deviceLabel?: string, ip?: string): Promise<{ token: string; expiresAt: Date; evicted: number }> {
  const portalUser = await db.customerPortalUser.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!portalUser || portalUser.status !== "ACTIVE") throw new ApiError("UNAUTHENTICATED", "Invalid credentials", 401);
  if (!await verifyCustomerPassword(password, portalUser.passwordHash)) {
    await db.auditLog.create({
      data: { actorType: "CUSTOMER", actorId: null, actorName: portalUser.email, action: "PORTAL_LOGIN_FAILED", entityType: "CustomerPortalUser", entityId: portalUser.id, source: "customer_app" },
    });
    throw new ApiError("UNAUTHENTICATED", "Invalid credentials", 401);
  }
  const passwordHash = isLegacyCustomerHash(portalUser.passwordHash)
    ? await hashCustomerPassword(password)
    : portalUser.passwordHash;
  const token = randomBytes(32).toString("hex");
  // Sweep round 3: hashed at rest (s1: digest) — a DB dump no longer yields
  // usable 14-day customer credentials.
  const expiresAt = new Date(Date.now() + SESSION_MIN * 60000);
  const loginAt = new Date();
  // The password-hash compare-and-swap and session creation share one
  // transaction. If a password reset commits first, this login cannot create
  // a session with the old password; if login commits first, reset revokes it.
  // Session-cap enforcement remains in the same transaction.
  const { evicted } = await db.$transaction(async (tx) => {
    const passwordGuard = await tx.customerPortalUser.updateMany({
      where: { id: portalUser.id, status: "ACTIVE", passwordHash: portalUser.passwordHash },
      data: { passwordHash, lastLoginAt: loginAt },
    });
    if (passwordGuard.count !== 1) {
      throw new ApiError("UNAUTHENTICATED", "Invalid credentials", 401);
    }
    // Hold shared locks on both the account and customer rows until the login
    // transaction commits. A concurrent suspension waits, then revokes this
    // newly-created session; a suspension that commits first makes this query
    // return no row and prevents session creation.
    let accountActive = false;
    if (process.env.DATABASE_URL?.startsWith("postgres")) {
      const rows = await tx.$queryRaw<Array<{ accountId: string }>>`SELECT ca."id" AS "accountId" FROM "CustomerAccount" ca JOIN "Customer" c ON c."id" = ca."customerId" WHERE ca."id" = ${portalUser.customerAccountId} AND ca."status" = 'ACTIVE' AND c."status" = 'ACTIVE' FOR SHARE OF ca, c`;
      accountActive = rows.length === 1;
    } else {
      const account = await tx.customerAccount.findUnique({
        where: { id: portalUser.customerAccountId },
        select: { status: true, customer: { select: { status: true } } },
      });
      accountActive = account?.status === "ACTIVE" && account.customer.status === "ACTIVE";
    }
    if (!accountActive) {
      throw new ApiError("ACCOUNT_SUSPENDED", "This account is not active. Contact support.", 403);
    }
    const created = await tx.customerSession.create({
      data: { token: hashSessionToken(token), portalUserId: portalUser.id, expiresAt, deviceLabel: deviceLabel?.slice(0, 120), ipAddress: ip?.slice(0, 60) },
    });
    const active = await tx.customerSession.findMany({
      where: { portalUserId: portalUser.id, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, createdAt: true, revokedAt: true, expiresAt: true },
      orderBy: { createdAt: "desc" },
    });
    const plan = pickSessionEvictions(active, CUSTOMER_SESSION_CAP, new Date(), created.id);
    let n = 0;
    if (plan.evictedIds.length) {
      const res = await tx.customerSession.updateMany({ where: { id: { in: plan.evictedIds } }, data: { revokedAt: new Date() } });
      n = res.count;
    }
    return { evicted: n };
  });
  await db.auditLog.create({
    data: { actorType: "CUSTOMER", actorId: null, actorName: portalUser.email, action: "PORTAL_LOGIN", entityType: "CustomerPortalUser", entityId: portalUser.id, afterJson: JSON.stringify({ evictedSessions: evicted }), source: "customer_app" },
  });
  return { token, expiresAt, evicted };
}

export async function customerFromToken(token: string | undefined): Promise<CustomerContext | null> {
  if (!token) return null;
  const include = { portalUser: { include: { account: { include: { customer: true } } } } };
  // Digest lookup first (current format); a legacy plaintext row is upgraded on
  // first successful read so existing app sessions survive the deploy.
  let session = await db.customerSession.findUnique({ where: { token: hashSessionToken(token) }, include });
  if (!session && !isSessionDigest(token)) {
    session = await db.customerSession.findUnique({ where: { token }, include });
    if (session && !session.revokedAt && session.expiresAt > new Date() && session.portalUser.status === "ACTIVE") {
      await db.customerSession.update({ where: { id: session.id }, data: { token: hashSessionToken(token) } }).catch(() => { });
    }
  }
  if (!session || session.revokedAt || isSessionExpired(session.expiresAt)) return null;
  if (session.portalUser.status !== "ACTIVE") return null;
  return { sessionId: session.id, portalUser: session.portalUser, account: session.portalUser.account };
}

/** FR-CUS-010: every mobile route resolves its caller; missing/bad token -> 401. */
export async function requireCustomer(req: NextRequest): Promise<CustomerContext> {
  const bearer = bearerTokenFromHeader(req.headers.get("authorization"));
  if (!bearer && req.cookies.get(CUSTOMER_COOKIE)?.value) assertBrowserMutationOrigin(req);
  const token = bearer ?? req.cookies.get(CUSTOMER_COOKIE)?.value;
  const ctx = await customerFromToken(token);
  if (!ctx) throw new ApiError("UNAUTHENTICATED", "Customer authentication required", 401);
  if (ctx.account.status !== "ACTIVE" || ctx.account.customer.status !== "ACTIVE") {
    throw new ApiError("ACCOUNT_SUSPENDED", "This account is not active. Contact support.", 403);
  }
  return ctx;
}

export async function verifyContactCode(email: string, code: string): Promise<void> {
  const key = email.trim().toLowerCase();
  // Contact verification accepts registration OTPs only. Password-reset OTPs
  // are purpose-isolated and cannot be replayed to verify a registration.
  const stored = await readVerifyCode(key, "register");
  if (!stored || !codeMatches(code, stored)) {
    if (stored) await recordVerifyFailure(key, "register", stored.storageKey);
    throw new ApiError("VALIDATION", "Invalid or expired verification code", 400);
  }

  const portalUser = await db.customerPortalUser.findUnique({
    where: { email: key },
    include: { account: { select: { customerId: true } } },
  });
  if (!portalUser) throw new ApiError("NOT_FOUND", "No portal account for this email", 404);

  // Compare-and-delete inside the same transaction as the verified-state
  // updates. Concurrent submissions of one valid OTP cannot both succeed.
  await db.$transaction(async (tx) => {
    const consumed = await tx.systemSetting.deleteMany({
      where: { key: stored.storageKey, value: stored.storageValue },
    });
    if (consumed.count !== 1) {
      throw new ApiError("VALIDATION", "Invalid or expired verification code", 400);
    }
    await tx.customerPortalUser.update({ where: { id: portalUser.id }, data: { contactVerified: true } });
    await tx.customer.update({
      where: { id: portalUser.account.customerId },
      data: { verifiedEmail: true, verifiedPhone: Boolean(portalUser.phone) },
    });
  });
}

export async function resetPassword(email: string, code: string, newPassword: string): Promise<void> {
  if (newPassword.length < 8) throw new ApiError("VALIDATION", "Password must be at least 8 characters");
  if (newPassword.length > 128) throw new ApiError("VALIDATION", "Password must be at most 128 characters");

  const key = email.trim().toLowerCase();
  // A reset request must prove possession of a RESET-purpose code. A pending
  // registration code must never be accepted as a password-reset credential.
  const stored = await readVerifyCode(key, "reset", false);
  if (!stored || !codeMatches(code, stored)) {
    if (stored) await recordVerifyFailure(key, "reset", stored.storageKey);
    throw new ApiError("VALIDATION", "Invalid or expired verification code", 400);
  }

  const portalUser = await db.customerPortalUser.findUnique({
    where: { email: key },
    include: { account: { select: { customerId: true } } },
  });
  if (!portalUser) throw new ApiError("NOT_FOUND", "No portal account for this email", 404);
  const passwordHash = await hashCustomerPassword(newPassword);

  // Consume the OTP, change the password, mark the verified contact and revoke
  // every existing session atomically. A competing reset loses the CAS delete.
  await db.$transaction(async (tx) => {
    const consumed = await tx.systemSetting.deleteMany({
      where: { key: stored.storageKey, value: stored.storageValue },
    });
    if (consumed.count !== 1) {
      throw new ApiError("VALIDATION", "Invalid or expired verification code", 400);
    }
    // Parent-row CAS serializes against loginCustomer's password-hash
    // guard. A login that committed first is revoked below; one that starts
    // after this reset sees the new hash and cannot mint with old credentials.
    const changed = await tx.customerPortalUser.updateMany({
      where: { id: portalUser.id, passwordHash: portalUser.passwordHash, status: "ACTIVE" },
      data: { contactVerified: true, passwordHash },
    });
    if (changed.count !== 1) {
      throw new ApiError("CONFLICT", "Account credentials changed; request a new password reset code", 409);
    }
    await tx.customer.update({
      where: { id: portalUser.account.customerId },
      data: { verifiedEmail: true, verifiedPhone: Boolean(portalUser.phone) },
    });
    await tx.customerSession.updateMany({
      where: { portalUserId: portalUser.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        actorType: "CUSTOMER", actorId: null, actorName: portalUser.email,
        action: "PORTAL_PASSWORD_RESET", entityType: "CustomerPortalUser", entityId: portalUser.id,
        afterJson: JSON.stringify({ sessionsRevoked: true }),
        source: "customer_app",
      },
    });
  });
}
/**
 * Password reset code request — anti-enumeration: behaves identically for known
 * and unknown emails (silent no-op returns `{ code: null, delivery: [] }`).
 * BR-044: the code is dispatched over Commtunnel WhatsApp/email to the contacts
 * already on file — it is NEVER read back from storage; the plaintext is
 * returned only for the dev OTP echo gate, and the route decides whether to
 * expose it (production responses carry the masked delivery summary).
 */
export async function requestPasswordReset(email: string): Promise<{ code: string | null; delivery: OtpDeliveryAttempt[] }> {
  const portalUser = await db.customerPortalUser.findUnique({
    where: { email: email.trim().toLowerCase() },
    include: { account: { select: { id: true, customer: { select: { phone: true } } } } },
  });
  if (!portalUser) return { code: null, delivery: [] }; // no account — stay silent (anti-enumeration)
  const code = newVerifyCode();
  await storeVerifyCode(email, code, "reset");
  // Phone precedence: the portal identity's phone, else the customer record's.
  const phone = portalUser.phone || portalUser.account.customer.phone;
  const delivery = await dispatchOtp({ purpose: "PASSWORD_RESET", email: portalUser.email, phone, code, customerAccountId: portalUser.customerAccountId });
  await db.auditLog.create({
    data: {
      actorType: "CUSTOMER", actorId: null, actorName: email.trim().toLowerCase(),
      action: "PORTAL_RESET_REQUESTED", entityType: "CustomerPortalUser", entityId: portalUser.id,
      source: "customer_app",
    },
  });
  return { code, delivery };
}
