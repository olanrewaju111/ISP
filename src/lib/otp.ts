// OTP wire format + presentation helpers (BR-044) — pure functions: no DB, no
// env, no provider calls. Everything that makes an OTP a credential lives here
// so it can be pinned by unit tests independently of the delivery engine:
//   • codes are hashed (sha256) the moment they touch storage — the plaintext
//     exists only in the outbound message and the issue-time dev echo;
//   • recipients are masked before they reach any row a human can read
//     (Notification inbox, audit trail, API responses);
//   • the log-side message builder physically has no code parameter, so a
//     plaintext code can never leak into the inbox/audit by accident.
import { createHash, createHmac } from "node:crypto";

/** OTP lifetime in minutes — shared by storage TTL and the message copy. */
export const OTP_TTL_MINUTES = 15;

/** sha256 of the (trimmed) code — the at-rest representation. */
export function codeDigest(code: string): string {
  return createHash("sha256").update(code.trim()).digest("hex");
}

/** Keyed digest for low-entropy OTPs; a database-only leak cannot enumerate codes offline. */
export function codeDigestHmac(code: string, pepper: string): string {
  if (pepper.length < 32) throw new Error("OTP pepper must contain at least 32 characters");
  return createHmac("sha256", pepper).update(`myworldconnect:portal-otp:v2:${code.trim()}`).digest("hex");
}

/** HMACed recipient budget key: Redis never stores raw email addresses or phone numbers. */
export function otpRecipientBudgetKey(channel: "wa" | "email", recipient: string, pepper: string): string {
  if (pepper.length < 32) throw new Error("OTP budget pepper must contain at least 32 characters");
  const trimmed = recipient.trim();
  // WhatsApp gateways commonly accept E.164 numbers with presentation
  // separators, or the international 00 prefix. Canonicalise those forms so
  // formatting changes cannot multiply a single recipient's send allowance.
  const normalized = channel === "wa"
    ? trimmed.replace(/[\\s().-]/g, "").replace(/^00/, "+")
    : trimmed.toLowerCase();
  if (!normalized) throw new Error("OTP budget recipient is required");
  const digest = createHmac("sha256", pepper)
    .update(`myworldconnect:otp-budget:v1:${channel}:${normalized}`)
    .digest("hex");
  return `otp:${channel}:${digest}`;
}

/** At-rest value: `h1:<sha256hex>:<expiryMs>:<failedAttempts>`. */
export function storedCodeValue(digest: string, expiryMs: number, attempts = 0): string {
  return `h1:${digest}:${expiryMs}:${attempts}`;
}

export function storedCodeValueHmac(digest: string, expiryMs: number, attempts = 0): string {
  return `h2:${digest}:${expiryMs}:${attempts}`;
}

export type ParsedStoredCode = { digest: string; attempts: number; expired: boolean; scheme: "h2" | "h1" | "legacy" };

/**
 * Parse an at-rest verification code value. Two formats exist:
 *   - `h1:<sha256hex>:<expiryMs>:<attempts>` (current);
 *   - legacy plaintext `<6digits>:<expiryMs>:<attempts>` written by pre-BR-044
 *     builds. Legacy rows are normalised to the digest form on read (and they
 *     die naturally within one 15-minute TTL), so no migration is needed and
 *     no in-flight code breaks across the deploy.
 */
export function parseStoredCodeValue(value: string, now = Date.now()): ParsedStoredCode | null {
  // `h1:` rows have FOUR segments (prefix, digest, expiry, attempts); legacy
  // plaintext rows have THREE. The digest itself never contains a colon.
  if (value.startsWith("h2:") || value.startsWith("h1:")) {
    const parts = value.split(":");
    if (parts.length !== 4) return null;
    const [scheme, digest, exp, attempts] = parts;
    const expiryMs = Number(exp);
    if (!digest || !/^[0-9a-f]{64}$/.test(digest) || exp === undefined || !Number.isSafeInteger(expiryMs)) return null;
    const attemptCount = Number(attempts);
    if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) return null;
    return { digest, attempts: attemptCount, expired: expiryMs < now, scheme: scheme as "h1" | "h2" };
  }
  const parts = value.split(":");
  if (parts.length !== 3) return null;
  const [plaintext, exp, attempts] = parts;
  const expiryMs = Number(exp);
  if (plaintext === undefined || exp === undefined || !Number.isSafeInteger(expiryMs)) return null;
  const attemptCount = Number(attempts);
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) return null;
  return { digest: codeDigest(plaintext), attempts: attemptCount, expired: expiryMs < now, scheme: "legacy" };
}

// ------------------------------------------------------------------ masking
/** `+2348012345678` → `+234•••678` — enough to recognise, useless to spam. */
export function maskPhone(phone: string): string {
  const p = phone.trim();
  if (p.length <= 4) return "•".repeat(Math.max(p.length, 1));
  if (p.length <= 8) return `${p.slice(0, 2)}${"•".repeat(p.length - 2)}`;
  return `${p.slice(0, 4)}${"•".repeat(3)}${p.slice(-3)}`;
}

/** `abayoj.lek1@gmail.com` → `a•••@gmail.com` — local part masked, domain kept. */
export function maskEmail(email: string): string {
  const e = email.trim();
  const at = e.indexOf("@");
  if (at <= 0) return "•••";
  const local = e.slice(0, at);
  const domain = e.slice(at);
  return `${local[0]}${"•".repeat(3)}${domain}`;
}

// ------------------------------------------------------------ message copy
export type OtpPurpose = "REGISTER" | "CONTACT_VERIFY" | "PASSWORD_RESET" | "HOTSPOT_RECOVERY";

const PURPOSE_LEAD: Record<OtpPurpose, string> = {
  REGISTER: "Welcome to MyWorldConnect!",
  CONTACT_VERIFY: "Confirm it's really you.",
  PASSWORD_RESET: "Password reset requested.",
  HOTSPOT_RECOVERY: "Hotspot access recovery requested.",
};

/**
 * The OUTBOUND message (the only place the plaintext code belongs outside the
 * CSPRNG). Kept SMS/WhatsApp-length: one lead, the code, the TTL, the safety line.
 */
export function otpOutboundText(purpose: OtpPurpose, code: string, minutes = OTP_TTL_MINUTES): string {
  return `${PURPOSE_LEAD[purpose]} Your MyWorldConnect verification code is ${code}. It expires in ${minutes} minutes. If you did not request this, ignore this message — nothing changes on your account.`;
}

/** Email subject for the EMAIL leg. */
export function otpEmailSubject(purpose: OtpPurpose): string {
  if (purpose === "PASSWORD_RESET") return "Your MyWorldConnect password reset code";
  if (purpose === "HOTSPOT_RECOVERY") return "Your MyWorldConnect hotspot recovery code";
  return "Your MyWorldConnect verification code";
}

/**
 * The LOG-SIDE body for Notification/audit rows. It has no `code` parameter —
 * structurally incapable of leaking the code into anything a human can read.
 */
export function otpLogBody(purpose: OtpPurpose, channel: string, maskedTo: string): string {
  return `A ${purpose.toLowerCase().replace("_", " ")} code was sent to ${maskedTo} via ${channel}. The code itself is never stored in the inbox or the audit trail.`;
}
