import { createHash } from "node:crypto";
import { spawn } from "node:child_process";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogData = Record<string, unknown>;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /(authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|api.?key|private.?key|shared.?secret|credential|voucher|(^|[_-])code($|[_-])|otp|chap|signature|session|refresh.?token|access.?token|payment.?reference|email|e-mail|phone|mobile|msisdn|user.?name|username|calling.?station|called.?station|mac(?:address)?|ip(?:address)?|customer.?id|subscriber.?id|transaction.?id|provider.?ref|reference)/i;
const MAX_DEPTH = 8;

/** Redaction is fail-closed: only an explicit false-like value disables it. */
export function isSensitiveRedactionEnabled(): boolean {
  const value = (process.env.HFX_LOG_REDACT_SENSITIVE ?? "true").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(value);
}
const MAX_ITEMS = 100;
const MAX_STRING = 4096;
const MAX_SUBPROCESS_CAPTURE_BYTES = 1024 * 1024;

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

function safeRedirectTarget(raw: string, depth: number): unknown {
  if (depth > 2) return { parseable: false, length: raw.length };
  let candidate = raw;
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(candidate); i++) {
    try { candidate = decodeURIComponent(candidate); } catch { break; }
  }
  return safeUrl(candidate, depth + 1);
}

function safeUrl(raw: string, depth = 0): unknown {
  try {
    const url = new URL(raw);
    const entries = [...url.searchParams.entries()];
    const params = entries.slice(0, MAX_ITEMS).map(([key, value]) => {
      const sensitive = isSensitiveRedactionEnabled() && SECRET_KEY.test(key);
      return {
        key: key.slice(0, 128),
        value: sensitive
          ? "[REDACTED]"
          : REDIRECT_QUERY_KEY.test(key)
            ? safeRedirectTarget(value, depth)
            : value.slice(0, 1024),
        length: sensitive ? null : value.length,
        encodedNewline: sensitive ? null : /%0[ad]/i.test(value),
        doubleEncoded: sensitive ? null : /%[0-9a-f]{2}/i.test(value),
      };
    });
    return {
      origin: url.origin,
      pathname: url.pathname.slice(0, 1024),
      query: params,
      queryTruncated: entries.length > MAX_ITEMS,
      hashPresent: Boolean(url.hash),
    };
  } catch {
    return { value: "[UNPARSEABLE_URL]", length: raw.length, fingerprint: createHash("sha256").update(raw).digest("hex").slice(0, 16) };
  }
}

function sanitize(value: unknown, key = "", depth = 0): unknown {
  if (isSensitiveRedactionEnabled() && SECRET_KEY.test(key)) return "[REDACTED]";
  if (depth > MAX_DEPTH) return "[MAX_DEPTH]";
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (/^(https?:\/\/|\/[^\s]*)/i.test(value) && (value.includes("?") || /^https?:\/\//i.test(value))) return safeUrl(value);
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
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>).slice(0, MAX_ITEMS)) {
      out[childKey] = sanitize(childValue, childKey, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function sanitizeLogData(value: unknown): unknown { return sanitize(value); }

export function logEvent(level: LogLevel, category: string, event: string, data: LogData = {}): void {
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


export type SubprocessResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/** Execute a child process with lifecycle logging; arguments/output are never logged verbatim. */
export function runSubprocess(
  command: string,
  args: string[],
  options: import("node:child_process").SpawnOptions = {},
): Promise<SubprocessResult> {
  const started = Date.now();
  const invocationId = createHash("sha256").update(`${process.pid}:${started}:${command}`).digest("hex").slice(0, 16);
  logEvent("info", "process", "subprocess.started", {
    invocationId, command, argumentCount: args.length,
    argumentFingerprints: args.map((arg) => createHash("sha256").update(arg).digest("hex").slice(0, 12)),
    cwd: options.cwd ?? process.cwd(),
  });
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, shell: false });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0, stderrBytes = 0;
    let stdoutTruncated = false, stderrTruncated = false;
    const appendBounded = (current: string, chunk: Buffer, currentBytes: number) => {
      const remaining = Math.max(0, MAX_SUBPROCESS_CAPTURE_BYTES - Buffer.byteLength(current));
      const kept = chunk.subarray(0, remaining);
      return { value: current + kept.toString(), bytes: currentBytes + chunk.length, truncated: chunk.length > remaining };
    };
    child.stdout?.on("data", (chunk: Buffer) => { const next = appendBounded(stdout, chunk, stdoutBytes); stdout = next.value; stdoutBytes = next.bytes; stdoutTruncated ||= next.truncated; });
    child.stderr?.on("data", (chunk: Buffer) => { const next = appendBounded(stderr, chunk, stderrBytes); stderr = next.value; stderrBytes = next.bytes; stderrTruncated ||= next.truncated; });
    child.on("error", (error) => {
      logEvent("error", "process", "subprocess.failed", {
        invocationId, command, durationMs: Date.now() - started, errorName: error instanceof Error ? error.name : "UNKNOWN",
      });
      reject(error);
    });
    child.on("close", (code, signal) => {
      const result = { code, signal, stdout, stderr };
      logEvent(code === 0 ? "info" : "error", "process", code === 0 ? "subprocess.completed" : "subprocess.nonzero_exit", {
        invocationId, command, durationMs: Date.now() - started, code, signal,
        stdoutBytes, stderrBytes, stdoutCapturedBytes: Buffer.byteLength(stdout), stderrCapturedBytes: Buffer.byteLength(stderr),
        stdoutTruncated, stderrTruncated,
        stdoutFingerprint: createHash("sha256").update(stdout).digest("hex").slice(0, 16),
        stderrFingerprint: createHash("sha256").update(stderr).digest("hex").slice(0, 16),
      });
      resolve(result);
    });
  });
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
