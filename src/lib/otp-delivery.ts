// OTP delivery orchestration (BR-044) — the half that was missing. Before this
// module, verification codes were minted (CSPRNG), stored (SystemSetting) and
// verified (mobile auth routes) but never LEFT the server: production delivery
// was a standing TODO and the only way a customer learned the code was the dev
// echo gate. This wires the two delivery legs the product actually promises:
//
//   WHATSAPP → Commtunnel gateway (customer's own channel of choice)
//   EMAIL    → Commtunnel gateway
//
// Adversarial posture (same doctrine as the rest of the hardening sweeps):
//   • the plaintext code exists ONLY in the outbound message — Notification
//     rows and audit rows are built by otpLogBody(), which has no code
//     parameter, so the inbox/audit cannot leak it even by accident;
//   • recipients are masked (maskPhone/maskEmail) in every row and every API
//     response — a breach of the console must not yield a contact list;
//   • per-RECIPIENT send budgets (independent of the per-IP/per-email route
//     limits): an attacker who rotates emails against one phone, or rotates
//     IPs against one email, cannot turn registration/reset into a paid
//     message-bombing channel — WhatsApp terminates cost real money;
//   • dispatch never throws: a messaging outage degrades the registration
//     response (delivery summary reports the failure honestly), it never 500s
//     an account creation that already succeeded.
import { createHmac } from "node:crypto";
import { newCorrelationId } from "@/lib/audit";
import { logEvent } from "@/lib/observability";
import { db } from "@/lib/db";
import { enforceRateLimitStrict } from "@/lib/rate-limit";
import { commtunnelWhatsApp, commtunnelEmail, normalizeCommTunnelPhone } from "@/lib/commtunnel";
import {
  maskEmail, maskPhone, otpEmailSubject, otpLogBody, otpOutboundText, OTP_TTL_MINUTES,
  type OtpPurpose, otpRecipientBudgetKey,
} from "@/lib/otp";

export type OtpChannel = "WHATSAPP" | "EMAIL";

export type OtpDeliveryAttempt = {
  channel: OtpChannel;
  to: string; // masked recipient — the only form the API ever exposes
  sent: boolean;
  detail: string;
};

// Cost backstops: fixed-window counters keyed by the RECIPIENT, not the caller.
// The route-level limits (register/reset/verify) cap per-IP and per-EMAIL
// request rates; these cap what actually costs money and what can harass a
// person on a channel they can't mute by rotating an email.
const WHATSAPP_BUDGET_PER_HOUR = 3;
const EMAIL_BUDGET_PER_HOUR = 6;

export type DispatchOtpOpts = {
  purpose: OtpPurpose;
  email: string;
  phone?: string | null;
  code: string;
  customerAccountId?: string | null;
  ttlMinutes?: number;
  correlationId?: string;
};

/**
 * Deliver an OTP over the channel policy: WhatsApp when a phone is on file,
 * email always (email is the required identity at registration and the reset
 * flow is keyed on it). Returns one attempt record per leg — sent or not —
 * with the recipient masked. Never throws.
 */
export async function dispatchOtp(opts: DispatchOtpOpts): Promise<OtpDeliveryAttempt[]> {
  const attempts: OtpDeliveryAttempt[] = [];
  const correlationId = opts.correlationId || newCorrelationId("otp-delivery");
  const dispatchStartedAt = Date.now();
  const safeLog = (level: "info" | "warn" | "error", event: string, data: Record<string, unknown> = {}) => {
    try { logEvent(level, "provider", event, { correlationId, purpose: opts.purpose, ...data }); } catch { /* observability must never change delivery outcome */ }
  };
  safeLog("info", "otp.delivery.started", { hasWhatsApp: Boolean(opts.phone), hasEmail: Boolean(opts.email) });
  const email = opts.email.trim().toLowerCase();
  const phone = opts.phone?.trim() || null;
  const canonicalPhone = phone ? normalizeCommTunnelPhone(phone) : null;
  const purpose = opts.purpose;
  const text = otpOutboundText(purpose, opts.code, opts.ttlMinutes ?? OTP_TTL_MINUTES);
  const budgetPepper = process.env.HFX_PORTAL_OTP_PEPPER
    || process.env.AUTH_SECRET
    || process.env.NEXTAUTH_SECRET
    || (process.env.NODE_ENV === "production" ? "" : "myworldconnect-local-otp-budget-pepper-2026");
  // Stable, opaque per-challenge keys make provider retries safe without putting
  // the OTP or raw contact into CommTunnel metadata. Same challenge + channel
  // reuses its key; a newly minted OTP gets a different key.
  const deliveryKey = (channel: OtpChannel, recipient: string) => createHmac("sha256", budgetPepper)
    .update(`myworldconnect:commtunnel-otp:v1:${purpose}:${channel}:${recipient.trim().toLowerCase()}:${opts.code}`)
    .digest("hex");

  // 1. WhatsApp leg — failure must not prevent the email fallback.
  if (phone) {
    const channelStartedAt = Date.now();
    const masked = maskPhone(phone);
    if (!canonicalPhone) {
      attempts.push({ channel: "WHATSAPP", to: masked, sent: false, detail: "WhatsApp recipient is not a valid international phone number" });
      safeLog("warn", "otp.delivery.channel_completed", { channel: "WHATSAPP", sent: false, reason: "INVALID_RECIPIENT", durationMs: Date.now() - channelStartedAt });
    } else {
      try {
        await enforceRateLimitStrict(otpRecipientBudgetKey("wa", canonicalPhone, budgetPepper), WHATSAPP_BUDGET_PER_HOUR, 3_600_000);
        const result = await commtunnelWhatsApp(canonicalPhone, text, deliveryKey("WHATSAPP", canonicalPhone));
        attempts.push({ channel: "WHATSAPP", to: masked, ...result });
        safeLog(result.sent ? "info" : "warn", "otp.delivery.channel_completed", { channel: "WHATSAPP", sent: result.sent, durationMs: Date.now() - channelStartedAt });
      } catch {
        attempts.push({ channel: "WHATSAPP", to: masked, sent: false, detail: "WhatsApp OTP budget or delivery service is temporarily unavailable" });
        safeLog("warn", "otp.delivery.channel_failed", { channel: "WHATSAPP", reason: "BUDGET_OR_PROVIDER_UNAVAILABLE", durationMs: Date.now() - channelStartedAt });
      }
    }
  }

  // 2. Email leg — always attempted independently.
  {
    const channelStartedAt = Date.now();
    const masked = maskEmail(email);
    try {
      await enforceRateLimitStrict(otpRecipientBudgetKey("email", email, budgetPepper), EMAIL_BUDGET_PER_HOUR, 3_600_000);
      const result = await commtunnelEmail(email, otpEmailSubject(purpose), `${text}\n\n— MyWorldConnect`, deliveryKey("EMAIL", email));
      attempts.push({ channel: "EMAIL", to: masked, ...result });
      safeLog(result.sent ? "info" : "warn", "otp.delivery.channel_completed", { channel: "EMAIL", sent: result.sent, durationMs: Date.now() - channelStartedAt });
    } catch {
      attempts.push({ channel: "EMAIL", to: masked, sent: false, detail: "Email OTP budget or delivery service is temporarily unavailable" });
      safeLog("warn", "otp.delivery.channel_failed", { channel: "EMAIL", reason: "BUDGET_OR_PROVIDER_UNAVAILABLE", durationMs: Date.now() - channelStartedAt });
    }
  }

  // 3. Bookkeeping — every leg recorded, both directions of honesty (SENT and
  //    FAILED), with code-free bodies and masked recipients.
  for (const a of attempts) {
    await db.notification.create({
      data: {
        audienceType: "CUSTOMER",
        customerAccountId: opts.customerAccountId ?? null,
        channel: a.channel,
        template: `OTP_${purpose}`,
        title: "Verification code",
        body: otpLogBody(purpose, a.channel, a.to),
        status: a.sent ? "SENT" : "FAILED",
        relatedType: "OTP",
        relatedId: opts.customerAccountId ?? null,
      },
    }).catch(() => { /* inbox bookkeeping is best-effort — delivery outcome still returned */ });
    await db.auditLog.create({
      data: {
        actorType: "CUSTOMER",
        actorId: null,
        actorName: "Customer", // never persist raw contact details in OTP audit metadata
        action: `OTP_${a.channel}${a.sent ? "" : "_FAILED"}`,
        entityType: opts.customerAccountId ? "CustomerPortalUser" : "OtpDelivery",
        // AuditLog.entityId is required; use the opaque dispatch correlation ID
        // when no customer account exists (e.g. password-reset lookup/budget probes).
        entityId: opts.customerAccountId ?? correlationId,
        afterJson: JSON.stringify({ purpose, to: a.to, detail: a.detail }),
        source: "otp_delivery",
        correlationId,
      },
    }).catch(() => { /* audit is best-effort here, same as notifications.ts */ });
  }

  safeLog(attempts.every((attempt) => attempt.sent) ? "info" : "warn", "otp.delivery.completed", {
    channelCount: attempts.length,
    sentCount: attempts.filter((attempt) => attempt.sent).length,
    failedCount: attempts.filter((attempt) => !attempt.sent).length,
    durationMs: Date.now() - dispatchStartedAt,
  });
  return attempts;
}
