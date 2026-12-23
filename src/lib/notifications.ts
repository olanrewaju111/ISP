// Notification delivery engine — FR-NTF-001..008.
// IN_APP rows are the platform's own inbox (dedupeKey, FR-NTF-006). SMS, EMAIL
// and WHATSAPP channels dispatch through provider adapters that activate from
// environment configuration only — no credentials are ever hardcoded or logged:
//   EMAIL     → RESEND_API_KEY         (https://api.resend.com/emails)
//   SMS       → TERMII_API_KEY         (https://api.ng.termii.com/api/sms/send) + TERMII_SENDER_ID
//   WHATSAPP  → COMMTUNNEL_API_KEY     (Commtunnel gateway, BR-044 — src/lib/commtunnel.ts)
// Without a configured provider the channel row is marked FAILED with reason
// "provider not configured", so the console shows the intent and the gap honestly.
// Every external fetch carries a hard timeout — a hung provider must never
// stall a registration response or a processor pass.
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { pickSmsFooter, recordImpression, type SmsFooter } from "@/lib/ad-serving";
import { commtunnelWhatsApp } from "@/lib/commtunnel";

export type DeliveryChannel = "IN_APP" | "SMS" | "EMAIL" | "WHATSAPP" | "PUSH";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const TERMII_ENDPOINT = "https://api.ng.termii.com/api/sms/send";

function emailFrom(): string {
  return (process.env.NOTIFICATIONS_FROM_EMAIL ?? "notifications@heedfx.ng").trim();
}

function smsSenderId(): string {
  return (process.env.TERMII_SENDER_ID ?? "HeedfxISP").trim();
}

async function sendEmail(to: string, subject: string, body: string): Promise<{ sent: boolean; detail: string }> {
  const key = (process.env.RESEND_API_KEY ?? "").trim();
  if (!key) return { sent: false, detail: "EMAIL provider not configured (RESEND_API_KEY)" };
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: emailFrom(), to, subject, text: body }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { sent: false, detail: `EMAIL provider HTTP ${res.status}: ${text.slice(0, 180)}` };
    }
    return { sent: true, detail: "EMAIL accepted by provider" };
  } catch (err) {
    return { sent: false, detail: `EMAIL dispatch error: ${err instanceof Error ? err.message : "unknown"}` };
  }
}

async function sendSms(to: string, body: string): Promise<{ sent: boolean; detail: string }> {
  const key = (process.env.TERMII_API_KEY ?? "").trim();
  if (!key) return { sent: false, detail: "SMS provider not configured (TERMII_API_KEY)" };
  try {
    const res = await fetch(TERMII_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, from: smsSenderId(), sms: body, type: "plain", channel: "generic", api_key: key }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    const payload = (await res.json().catch(() => ({}))) as { status?: string; message?: string };
    if (!res.ok || payload.status === "error") {
      return { sent: false, detail: `SMS provider rejected: ${String(payload.message ?? `HTTP ${res.status}`)}` };
    }
    return { sent: true, detail: "SMS accepted by provider" };
  } catch (err) {
    return { sent: false, detail: `SMS dispatch error: ${err instanceof Error ? err.message : "unknown"}` };
  }
}

/** Resolve the contact for a customer account — Customer.phone / Customer.email. */
async function customerContacts(customerAccountId: string): Promise<{ phone: string | null; email: string | null; adConsent: boolean }> {
  const account = await db.customerAccount.findUnique({
    where: { id: customerAccountId },
    include: { customer: { select: { phone: true, email: true } } },
  });
  return { phone: account?.customer.phone ?? null, email: account?.customer.email ?? null, adConsent: account?.adConsent === true };
}

/**
 * Multi-channel notification. IN_APP always lands in the platform inbox;
 * SMS/EMAIL additionally dispatch to the configured providers (FR-NTF-002/003).
 * Safe to call from any engine — a provider failure never throws to the caller.
 */
export async function sendNotification(opts: {
  audienceType: "CUSTOMER" | "AGENT" | "STAFF";
  customerAccountId?: string;
  agentId?: string;
  userId?: string;
  title: string;
  body: string;
  template?: string;
  channels?: DeliveryChannel[];
  dedupeKey?: string;
  relatedType?: string;
  relatedId?: string;
}): Promise<{ inApp: boolean; dispatched: { channel: DeliveryChannel; sent: boolean; detail: string }[] }> {
  const channels = opts.channels ?? ["IN_APP"];
  const dispatched: { channel: DeliveryChannel; sent: boolean; detail: string }[] = [];

  // 1. In-app inbox row (existing semantics, dedupe by key)
  if (channels.includes("IN_APP")) {
    await db.notification.create({
      data: {
        audienceType: opts.audienceType, customerAccountId: opts.customerAccountId ?? null,
        agentId: opts.agentId ?? null, userId: opts.userId ?? null, channel: "IN_APP",
        template: opts.template ?? null, title: opts.title, body: opts.body, status: "SENT",
        dedupeKey: opts.dedupeKey, relatedType: opts.relatedType ?? null, relatedId: opts.relatedId ?? null,
      },
    }).catch(() => { /* duplicate dedupeKey — skip (FR-NTF-006) */ });
    dispatched.push({ channel: "IN_APP", sent: true, detail: "In-app inbox" });
  }

  // 2. External channels
  if (channels.includes("SMS") || channels.includes("EMAIL") || channels.includes("WHATSAPP")) {
    let contacts = { phone: null as string | null, email: null as string | null, adConsent: false };
    if (opts.customerAccountId) contacts = await customerContacts(opts.customerAccountId);
    if (opts.agentId && !contacts.email) {
      const agent = await db.agent.findUnique({ where: { id: opts.agentId }, select: { email: true, phone: true } });
      contacts.email = contacts.email ?? agent?.email ?? null;
      contacts.phone = contacts.phone ?? agent?.phone ?? null;
    }
    if (channels.includes("SMS")) {
      if (contacts.phone) {
        // BR-042 Stage-8: customer SMS may carry a sponsored footer (SMS_FOOTER
        // surface). Footer selection applies every serving gate server-side and
        // counts nothing by itself; the impression is recorded only when the
        // provider ACCEPTS the message, so undelivered SMS never bill. The
        // recipient identifier reaches the ad tables only as an anonymised,
        // daily-rotating pseudonym — never the raw phone number.
        let footer: SmsFooter | null = null;
        if (opts.audienceType === "CUSTOMER" && opts.customerAccountId && contacts.adConsent) {
          footer = await pickSmsFooter(new Date(), contacts.adConsent).catch(() => null);
        }
        const text = footer ? `${opts.title}. ${opts.body} ${footer.text}` : `${opts.title}. ${opts.body}`;
        const r = await sendSms(contacts.phone, text);
        if (footer && r.sent) {
          await recordImpression(footer.placementId, footer.campaignId, "SMS_FOOTER", `sms:${contacts.phone}`, new Date(), true)
            .catch(() => { /* impression accounting is best-effort — never fail the notification */ });
        }
        dispatched.push({ channel: "SMS", ...r });
      } else {
        dispatched.push({ channel: "SMS", sent: false, detail: "No phone number on record" });
      }
    }
    if (channels.includes("WHATSAPP")) {
      if (contacts.phone) {
        const r = await commtunnelWhatsApp(contacts.phone, `${opts.title}. ${opts.body}`);
        dispatched.push({ channel: "WHATSAPP", ...r });
      } else {
        dispatched.push({ channel: "WHATSAPP", sent: false, detail: "No phone number on record" });
      }
    }
    if (channels.includes("EMAIL")) {
      if (contacts.email) {
        const r = await sendEmail(contacts.email, opts.title, `${opts.body}\n\n— MyWorldConnect`);
        dispatched.push({ channel: "EMAIL", ...r });
      } else {
        dispatched.push({ channel: "EMAIL", sent: false, detail: "No email address on record" });
      }
    }
  }

  // Record external dispatch attempts (visible in console; audit for privileged visibility)
  for (const d of dispatched.filter((x) => x.channel !== "IN_APP")) {
    await db.notification.create({
      data: {
        audienceType: opts.audienceType, customerAccountId: opts.customerAccountId ?? null,
        agentId: opts.agentId ?? null, userId: opts.userId ?? null, channel: d.channel,
        template: opts.template ?? null, title: opts.title, body: opts.body,
        status: d.sent ? "SENT" : "FAILED",
        dedupeKey: opts.dedupeKey ? `${opts.dedupeKey}-${d.channel}` : undefined,
        relatedType: opts.relatedType ?? null, relatedId: opts.relatedId ?? null,
      },
    }).catch(() => { /* dedupe skip */ });
    await audit({
      actor: null, action: `NOTIFY_${d.channel}${d.sent ? "" : "_FAILED"}`, entityType: "Notification",
      entityId: opts.relatedId ?? opts.dedupeKey ?? "notification", after: { channel: d.channel, detail: d.detail },
    }).catch(() => { /* audit is best-effort here */ });
  }
  return { inApp: dispatched.some((d) => d.channel === "IN_APP"), dispatched };
}
