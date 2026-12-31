import { createHash, createHmac } from "node:crypto";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogData = Record<string, unknown>;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /(authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|auth|nonce|state|sig|api.?key|access.?key|private.?key|shared.?secret|credential|voucher|ticket|(^|[_-])code($|[_-])|otp|chap|signature|session|refresh.?token|access.?token|payment.?reference|email|e-mail|phone|mobile|msisdn|user.?name|username|calling.?station|called.?station|mac(?:address)?|ip(?:address)?|customer.?id|subscriber.?id|user.?id|device.?id|transaction.?id|provider.?ref|reference)/i;
const MAX_DEPTH = 8;

/** Production redaction is mandatory; opt-out is restricted to non-production diagnostics. */
export function isSensitiveRedactionEnabled(): boolean {
  if (process.env.NODE_ENV === "production") return true;
  const value = (process.env.HFX_LOG_REDACT_SENSITIVE ?? "true").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(value);
}
const MAX_ITEMS = 100;
const MAX_STRING = 4096;

export function isLogEnabled(category = "runtime"): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.HFX_LOG_ENABLED ?? "false") && categoryEnabled(category);
}

function categoryEnabled(category: string): boolean {
  const raw = process.env[`HFX_LOG_${category.toUpperCase()}_ENABLED`];
  return raw === undefined ? true : /^(1|true|yes|on)$/i.test(raw);
}

function threshold(): number {
  const value = (process.env.HFX_LOG_LEVEL ?? "info").toLowerCase() as LogLevel;
  return LEVELS[value] ?? LEVELS.info;
}

const REDIRECT_QUERY_KEY = /^(dst|redirect|redirect_uri|redirect_url|return|returnto|return_url|next|continue|callback|target|url|goto|origin)$/i;
function isSafeDisplayQueryValue(key: string, value: string): boolean {
  switch (key.toLowerCase()) {
    case "popup": return /^(true|false|0|1)$/i.test(value);
    case "lang":
    case "locale": return /^[a-z]{2}(?:-[a-z]{2})?$/i.test(value);
    case "theme":
    case "mode": return /^(light|dark|system)$/i.test(value);
    case "page":
    case "limit": return /^\d{1,4}$/.test(value);
    case "sort": return /^(asc|desc|name|date|createdAt|updatedAt)$/i.test(value);
    case "type": return /^(success|error|warning|info|hotspot|residential|business)$/i.test(value);
    case "tab": return /^(overview|details|settings|activity|usage|billing)$/i.test(value);
    default: return false;
  }
}
const URL_VALUE_KEY = /^(url|uri|location|redirect|redirecturl|returnurl|actionurl|callbackurl|targeturl)$/i;

function safeRedirectTarget(raw: string, depth: number): unknown {
  if (depth > 2) return { parseable: false, length: raw.length };
  let candidate = raw;
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(candidate); i++) {
    try { candidate = decodeURIComponent(candidate); } catch { break; }
  }
  return safeUrl(candidate, depth + 1);
}

const PATH_SECRET_MARKER = /^(?:reset|password-reset|token|session|auth|login|claim|voucher|recovery|verify|verification|invite|magic-link|device-rebind)$/i;

function safePathname(pathname: string): string {
  const segments = pathname.split("/");
  return segments.map((segment, index) => {
    if (!segment) return segment;
    const followsSecretMarker = PATH_SECRET_MARKER.test(segments[index - 1] ?? "");
    const opaqueToken = /^[A-Za-z0-9_-]{20,}$/.test(segment) || /^(?:[A-Za-z0-9_-]|%[0-9a-f]{2}){20,}$/i.test(segment);
    if (followsSecretMarker || opaqueToken || segment.length > 64 || /@/.test(segment) || /^\d{5,}$/.test(segment) || /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(segment) || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment) || /^[0-9a-f]{12}$/i.test(segment)) return "[REDACTED_SEGMENT]";
    return segment.slice(0, 64);
  }).join("/");
}

function safeOrigin(url: URL): string {
  const host = url.hostname;
  const isIpv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
  const isIpv6 = /^\[[0-9a-f:]+\]$/i.test(host);
  const safeHost = isIpv4 || isIpv6 ? "[REDACTED_HOST]" : host;
  return `${url.protocol}//${safeHost}${url.port ? `:${url.port}` : ""}`;
}

function safeUrl(raw: string, depth = 0): unknown {
  if (raw.length > MAX_STRING) return { value: "[URL_TOO_LARGE]", length: raw.length, fingerprint: fingerprintLogValue(raw) };
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { value: "[UNSAFE_URL_SCHEME]", length: raw.length, fingerprint: fingerprintLogValue(raw) };
    }
    const params: Array<Record<string, unknown>> = [];
    let queryTruncated = false;
    for (const [key, value] of url.searchParams) {
      if (params.length >= MAX_ITEMS) { queryTruncated = true; break; }
      const isRedirectTarget = REDIRECT_QUERY_KEY.test(key);
      const safeDisplayValue = isSafeDisplayQueryValue(key, value);
      const sensitive = isSensitiveRedactionEnabled() && !safeDisplayValue && !isRedirectTarget;
      params.push({
        key: sensitive ? "[REDACTED_KEY]" : key.slice(0, 128),
        value: sensitive
          ? "[REDACTED]"
          : isRedirectTarget
            ? safeRedirectTarget(value, depth)
            : value.slice(0, 1024),
        length: sensitive ? null : value.length,
        encodedNewline: sensitive ? null : /%0[ad]/i.test(value),
        doubleEncoded: sensitive ? null : /%[0-9a-f]{2}/i.test(value),
      });
    }
    return {
      origin: safeOrigin(url),
      pathname: safePathname(url.pathname),
      query: params,
      queryTruncated,
      hashPresent: Boolean(url.hash),
    };
  } catch {
    return { value: "[UNPARSEABLE_URL]", length: raw.length, fingerprint: fingerprintLogValue(raw) };
  }
}

function sanitize(value: unknown, key = "", depth = 0): unknown {
  if (isSensitiveRedactionEnabled() && SECRET_KEY.test(key)) return "[REDACTED]";
  if (depth > MAX_DEPTH) return "[MAX_DEPTH]";
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value) || (/^[a-z][a-z0-9+.-]*:/i.test(value) && URL_VALUE_KEY.test(key)) || (value.startsWith("/") && URL_VALUE_KEY.test(key))) return safeUrl(value);
    const clipped = value.slice(0, MAX_STRING);
    return isSensitiveRedactionEnabled()
      ? clipped.replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]")
        .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*)[^\s&,;]+/gi, "$1[REDACTED]")
      : clipped;
  }
  if (value instanceof Error) return { name: value.name, message: sanitize(value.message, "errorMessage", depth + 1), stack: /^(1|true|yes|on)$/i.test(process.env.HFX_LOG_STACKS ?? "0") ? value.stack?.slice(0, 8000) : undefined };
  if (value instanceof URL) return safeUrl(value.toString());
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => sanitize(item, key, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    let count = 0;
    for (const childKey in record) {
      if (!Object.prototype.hasOwnProperty.call(record, childKey)) continue;
      if (count >= MAX_ITEMS) break;
      count++;
      out[childKey] = sanitize(record[childKey], childKey, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Stable pseudonymous fingerprints are emitted only when a dedicated secret is configured. */
export function fingerprintLogValue(value: string): string | null {
  const secret = (process.env.HFX_LOG_FINGERPRINT_SECRET ?? "").trim();
  if (!/^[0-9a-f]{64}$/i.test(secret)) return null;
  return createHmac("sha256", secret).update(value, "utf8").digest("hex").slice(0, 16);
}

export function sanitizeLogData(value: unknown): unknown { return sanitize(value); }

export function logEvent(level: LogLevel, category: string, event: string, data: LogData = {}): void {
  // Observability is deliberately best-effort. A broken console transport,
  // hostile metadata getter, or serialization failure must never change the
  // outcome of payment, RADIUS, NAS, or worker business logic.
  try {
    if (!isLogEnabled(category) || LEVELS[level] < threshold()) return;
    // Caller data is untrusted metadata: it must never overwrite the logger's
    // authoritative envelope (timestamp, severity, category, event, or process).
    const record = {
      ...sanitize(data) as LogData,
      timestamp: new Date().toISOString(),
      level,
      service: process.env.HFX_LOG_SERVICE ?? "myworldconnect",
      environment: process.env.NODE_ENV ?? "development",
      category,
      event,
      pid: process.pid,
    };
    const line = JSON.stringify(record);
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  } catch {
    // Never let logging failures interrupt application work.
  }
}

export function logSpan<T>(category: string, name: string, data: LogData, operation: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const spanId = createHash("sha256").update(`${process.pid}:${started}:${name}`).digest("hex").slice(0, 16);
  logEvent("info", category, `${name}.started`, { ...data, spanId });
  return operation().then((result) => {
    logEvent("info", category, `${name}.completed`, { ...data, spanId, durationMs: Date.now() - started });
    return result;
  }).catch((error) => {
    logEvent("error", category, `${name}.failed`, { ...data, spanId, durationMs: Date.now() - started, errorName: error instanceof Error ? error.name : "UNKNOWN" });
    throw error;
  });
}

export function logProcessResult(event: string, data: LogData): void {
  logEvent("info", "process", event, data);
}


export function logHttpResponse(response: Response, context: Record<string, unknown> = {}): void {
  const location = response.headers.get("location");
  logEvent("info", "http", "response.completed", {
    ...context,
    status: response.status,
    redirected: response.redirected || (response.status >= 300 && response.status < 400),
    redirectLocation: location,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    durationMs: typeof context.durationMs === "number" ? context.durationMs : undefined,
  });
}