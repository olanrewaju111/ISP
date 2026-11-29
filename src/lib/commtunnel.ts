// Commtunnel gateway adapter (BR-044) — WhatsApp + email dispatch through the
// customer's messaging gateway, wired with the same rules as every other
// provider adapter in this codebase (Resend email, Termii SMS):
//   • credentials live ONLY in the environment — never hardcoded, never logged;
//   • unconfigured → honest `{ sent: false }` with the missing variable named,
//     so the console shows the intent and the gap (notifications.ts doctrine);
//   • provider failures never throw to the caller — they become FAILED rows;
//   • a hard fetch timeout — a hung gateway must never stall a registration
//     response or a processor pass.
//
// Environment:
//   COMMTUNNEL_API_KEY           bearer token — required for the adapter to arm
//   COMMTUNNEL_API_BASE          default https://api.commtunnel.cloud
//                                (the user-facing name "Commtunnel.colud" is
//                                treated as the .cloud domain typo it is; the
//                                base is overridable for private deployments)
//   COMMTUNNEL_WHATSAPP_PATH     default /v1/whatsapp/send
//   COMMTUNNEL_EMAIL_PATH        default /v1/email/send
//   COMMTUNNEL_WHATSAPP_SENDER   optional WhatsApp sender id/number
//   COMMTUNNEL_FROM_EMAIL        optional envelope from (falls back to
//                                NOTIFICATIONS_FROM_EMAIL, then the platform default)
//   COMMTUNNEL_TIMEOUT_MS        default 10000
//
// Payloads follow the Commtunnel unified send convention: bearer auth, JSON
// body, `{ ok: true }`-style acknowledgements parsed defensively.
const DEFAULT_BASE = "https://api.commtunnel.cloud";
const DEFAULT_WHATSAPP_PATH = "/v1/whatsapp/send";
const DEFAULT_EMAIL_PATH = "/v1/email/send";
const DEFAULT_TIMEOUT_MS = 10_000;

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function commtunnelBase(): string {
  return (env("COMMTUNNEL_API_BASE") || DEFAULT_BASE).replace(/\/+$/, "");
}

function commtunnelTimeoutMs(): number {
  const n = Number(env("COMMTUNNEL_TIMEOUT_MS"));
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 60_000) : DEFAULT_TIMEOUT_MS;
}

function emailFrom(): string {
  return env("COMMTUNNEL_FROM_EMAIL") || env("NOTIFICATIONS_FROM_EMAIL") || "notifications@heedfx.ng";
}

/** True when the gateway is armed. OTP dispatch checks this per channel. */
export function commtunnelConfigured(): boolean {
  return env("COMMTUNNEL_API_KEY").length > 0;
}

async function commtunnelPost(
  path: string,
  payload: Record<string, unknown>,
  label: string,
): Promise<{ sent: boolean; detail: string }> {
  const key = env("COMMTUNNEL_API_KEY");
  if (!key) return { sent: false, detail: `${label} provider not configured (COMMTUNNEL_API_KEY)` };
  try {
    const res = await fetch(`${commtunnelBase()}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(commtunnelTimeoutMs()),
      cache: "no-store",
    });
    // Acknowledgement parsed defensively — the gateway's exact envelope is a
    // private contract, so any `{ ok }` / `{ status }` / `{ message }` shape works.
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; status?: string | number; message?: string; id?: string };
    const rejected = !res.ok || data.ok === false || String(data.status ?? "").toLowerCase() === "error";
    if (rejected) {
      return { sent: false, detail: `${label} rejected by Commtunnel: ${String(data.message ?? `HTTP ${res.status}`).slice(0, 180)}` };
    }
    return { sent: true, detail: `${label} accepted by Commtunnel${data.id ? ` (id ${String(data.id).slice(0, 40)})` : ""}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown";
    // Timeout errors name their cause without leaking anything sensitive.
    return { sent: false, detail: `${label} dispatch error: ${msg.slice(0, 180)}` };
  }
}

/** WhatsApp leg — the code rides in `message` as plain text. */
export function commtunnelWhatsApp(to: string, message: string): Promise<{ sent: boolean; detail: string }> {
  const sender = env("COMMTUNNEL_WHATSAPP_SENDER");
  return commtunnelPost(
    env("COMMTUNNEL_WHATSAPP_PATH") || DEFAULT_WHATSAPP_PATH,
    { channel: "whatsapp", to, ...(sender ? { sender } : {}), type: "text", message },
    "WhatsApp",
  );
}

/** Email leg — subject + plain-text body. */
export function commtunnelEmail(to: string, subject: string, text: string): Promise<{ sent: boolean; detail: string }> {
  return commtunnelPost(
    env("COMMTUNNEL_EMAIL_PATH") || DEFAULT_EMAIL_PATH,
    { from: emailFrom(), to, subject, text },
    "EMAIL",
  );
}
