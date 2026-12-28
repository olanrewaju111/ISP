// CommTunnel Public API adapter — WhatsApp Cloud + transactional email.
// Contract pinned to the supplied OpenAPI 3.0.3 specification.
//
// Acceptance is deliberately distinguished from delivery: WhatsApp 200/201
// means handed to Meta Graph; email 202 means queued. Neither proves recipient
// delivery. Provider failures are returned to the caller and never throw.
//
// Environment:
//   COMMTUNNEL_API_KEY       Bearer API key (required)
//   COMMTUNNEL_API_BASE      default https://api.commtunnel.cloud
//   COMMTUNNEL_WHATSAPP_PATH default /v1/public/whatsapp/send
//   COMMTUNNEL_EMAIL_PATH    default /v1/public/emails/send
//   COMMTUNNEL_FROM_EMAIL    falls back to NOTIFICATIONS_FROM_EMAIL
//   COMMTUNNEL_TIMEOUT_MS    default 10000
const DEFAULT_BASE = "https://api.commtunnel.cloud";
const DEFAULT_WHATSAPP_PATH = "/v1/public/whatsapp/send";
const DEFAULT_EMAIL_PATH = "/v1/public/emails/send";
const DEFAULT_TIMEOUT_MS = 10_000;

type ProviderResult = { sent: boolean; detail: string };

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function commtunnelBase(): string {
  const configured = env("COMMTUNNEL_API_BASE") || DEFAULT_BASE;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error("CommTunnel API base URL is invalid");
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("CommTunnel API base URL must be an origin without credentials, path, query, or fragment");
  }
  if (process.env.NODE_ENV === "production") {
    if (url.protocol !== "https:" || url.hostname !== "api.commtunnel.cloud") {
      throw new Error("Production CommTunnel API base must be https://api.commtunnel.cloud");
    }
  } else if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(url.hostname))) {
    throw new Error("Non-production CommTunnel API base must use HTTPS (HTTP is allowed only for loopback tests)");
  }
  return url.origin;
}

function commtunnelTimeoutMs(): number {
  const n = Number(env("COMMTUNNEL_TIMEOUT_MS"));
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 60_000) : DEFAULT_TIMEOUT_MS;
}

function emailFrom(): string {
  return env("COMMTUNNEL_FROM_EMAIL") || env("NOTIFICATIONS_FROM_EMAIL") || "notifications@heedfx.ng";
}

export function commtunnelConfigured(): boolean {
  return env("COMMTUNNEL_API_KEY").length > 0;
}

/**
 * CommTunnel requires an international destination. Customer-entered Nigerian
 * national numbers (11 digits beginning with 0) are canonicalised to +234;
 * already international numbers retain their country code. This canonical form
 * is also used for OTP recipient budgets so formatting cannot bypass limits.
 */
export function normalizeCommTunnelPhone(raw: string): string | null {
  const compact = raw.trim().replace(/[\\s().-]/g, "");
  if (!compact) return null;
  let digits = compact;
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("+")) digits = digits.slice(1);
  if (/^0\\d{10}$/.test(digits)) digits = `234${digits.slice(1)}`;
  if (!/^[1-9]\\d{7,14}$/.test(digits)) return null;
  return `+${digits}`;
}

async function commtunnelPost(
  path: string,
  payload: Record<string, unknown>,
  label: string,
  acceptedStatuses: readonly number[],
): Promise<ProviderResult> {
  const key = env("COMMTUNNEL_API_KEY");
  if (!key) return { sent: false, detail: `${label} provider not configured (COMMTUNNEL_API_KEY)` };

  try {
    const res = await fetch(`${commtunnelBase()}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(commtunnelTimeoutMs()),
      cache: "no-store",
    });
    const data = await res.json().catch(() => null) as
      | { id?: unknown; status?: unknown; code?: unknown; error?: unknown; requestId?: unknown }
      | null;

    // The OpenAPI contract defines channel-specific accepted HTTP statuses.
    // Do not treat arbitrary 2xx responses, HTML proxies, or malformed JSON as
    // accepted: those are commonly misconfigured gateways and false positives.
    const accepted = acceptedStatuses.includes(res.status) && !!data && typeof data === "object" && !Array.isArray(data);
    if (!accepted) {
      const code = typeof data?.code === "string" ? data.code : "";
      const safeCode = /^[A-Z0-9_:-]{1,80}$/.test(code) ? code : "";
      const requestId = typeof data?.requestId === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(data.requestId) ? data.requestId : "";
      const reason = safeCode || `HTTP ${res.status}`;
      return { sent: false, detail: `${label} rejected by CommTunnel: ${reason.slice(0, 160)}${requestId ? ` (request ${requestId.slice(0, 40)})` : ""}` };
    }

    const externalId = typeof data.id === "string" ? data.id.slice(0, 40) : "";
    const status = typeof data.status === "string" ? data.status.slice(0, 32) : "accepted";
    return {
      sent: true,
      detail: `${label} accepted by CommTunnel (${status})${externalId ? ` [${externalId}]` : ""}; delivery not yet confirmed`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown";
    return { sent: false, detail: `${label} dispatch error: ${msg.slice(0, 160)}` };
  }
}

/** WhatsApp Cloud text handoff. API accepts international digits, optional +. */
export function commtunnelWhatsApp(to: string, body: string, idempotencyKey?: string): Promise<ProviderResult> {
  const recipient = normalizeCommTunnelPhone(to);
  if (!recipient) {
    return Promise.resolve({ sent: false, detail: "WhatsApp recipient must be a valid international phone number" });
  }
  return commtunnelPost(
    DEFAULT_WHATSAPP_PATH,
    { to: recipient, body, ...(idempotencyKey ? { idempotencyKey } : {}) },
    "WhatsApp",
    [200, 201],
  );
}

/** Transactional email queue. HTTP 202 means queued, not delivered. */
export function commtunnelEmail(to: string, subject: string, text: string, idempotencyKey?: string): Promise<ProviderResult> {
  const recipient = to.trim().toLowerCase();
  const from = emailFrom();
  if (!/^\S+@\S+\.\S+$/.test(recipient) || !/^\S+@\S+\.\S+$/.test(from)) {
    return Promise.resolve({ sent: false, detail: "Email sender or recipient address is invalid" });
  }
  return commtunnelPost(
    DEFAULT_EMAIL_PATH,
    { from, to: recipient, subject, text, ...(idempotencyKey ? { idempotencyKey } : {}) },
    "EMAIL",
    [202],
  );
}
