import { NextRequest, NextResponse } from "next/server";

const SECRET_KEY = /(authorization|cookie|password|passwd|secret|token|api.?key|private.?key|credential|voucher|(^|[_-])code($|[_-])|otp|chap|signature|session)/i;

const REDIRECT_KEYS = /^(dst|redirect|redirect_uri|redirect_url|return|returnto|return_url|next|continue|callback|target|url|goto|origin)$/i;

function redirectTargetSnapshot(value: string): unknown {
  let candidate = value;
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(candidate); i++) {
    try { candidate = decodeURIComponent(candidate); } catch { break; }
  }
  try {
    const target = new URL(candidate);
    return { origin: target.origin, pathname: target.pathname, query: querySnapshot(target) };
  } catch {
    return { parseable: false, length: value.length };
  }
}

function querySnapshot(url: URL) {
  return [...url.searchParams.entries()].slice(0, 100).map(([key, value]) => ({
    key: key.slice(0, 128),
    // Global middleware is deliberately metadata-only. Route-specific,
    // allowlisted diagnostics can record safe business context separately.
    sensitive: SECRET_KEY.test(key),
    valueType: "string",
    valueLength: SECRET_KEY.test(key) ? undefined : value.length,
    redirectTarget: REDIRECT_KEYS.test(key) ? redirectTargetSnapshot(value) : undefined,
    encodedNewline: /%0[ad]/i.test(value),
    nestedEncoding: /%[0-9a-f]{2}/i.test(value),
  }));
}

function emit(record: Record<string, unknown>) {
  if (!/^(1|true|yes|on)$/i.test(process.env.HFX_LOG_ENABLED ?? "false")) return;
  if (!/^(1|true|yes|on)$/i.test(process.env.HFX_LOG_HTTP_ENABLED ?? "true")) return;
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "info",
    service: process.env.HFX_LOG_SERVICE ?? "myworldconnect",
    category: "http",
    ...record,
  }));
}

async function requestBodySnapshot(request: NextRequest): Promise<unknown> {
  const contentType = request.headers.get("content-type") ?? "";
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (!contentLength) return { captured: false, reason: "content_length_unavailable" };
  if (contentLength > 65536) return { captured: false, reason: "body_over_64kb", contentLength };
  try {
    if (contentType.includes("application/json")) {
      const body = await request.clone().json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return { bodyType: typeof body };
      const fields = Object.entries(body as Record<string, unknown>).slice(0, 100).map(([key, value]) => {
        const sensitive = SECRET_KEY.test(key);
        return {
          key: key.slice(0, 128),
          sensitive,
          valueType: value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
          ...(!sensitive && typeof value === "string" ? { valueLength: value.length } : {}),
          ...(!sensitive && Array.isArray(value) ? { itemCount: value.length } : {}),
        };
      });
      return { fieldCount: Object.keys(body as Record<string, unknown>).length, fields };
    }
    if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data")) {
      const form = await request.clone().formData();
      const fields: Record<string, unknown>[] = [];
      for (const [key, value] of form.entries()) {
        if (fields.length >= 100) break;
        const sensitive = SECRET_KEY.test(key);
        fields.push({
          key: key.slice(0, 128),
          sensitive,
          valueType: typeof value === "string" ? "string" : "file",
          ...(!sensitive && typeof value === "string" ? { valueLength: value.length } : {}),
          ...(!sensitive && typeof value !== "string" ? { fileType: value.type, fileSize: value.size } : {}),
        });
      }
      return { fieldCount: fields.length, fields };
    }
    return { captured: false, reason: "unsupported_content_type" };
  } catch {
    return { captured: false, reason: "body_unavailable_or_unparseable" };
  }
}

export async function middleware(request: NextRequest) {
  const started = Date.now();
  const url = request.nextUrl;
  const suppliedTraceId = request.headers.get("x-mwc-trace-id");
  const requestId = suppliedTraceId && /^[a-zA-Z0-9._:-]{8,96}$/.test(suppliedTraceId)
    ? suppliedTraceId
    : crypto.randomUUID();
  const redirectParameters = [...url.searchParams.entries()]
    .filter(([key]) => REDIRECT_KEYS.test(key))
    .slice(0, 40)
    .map(([key, value]) => ({
      key,
      value: SECRET_KEY.test(key) ? "[REDACTED]" : redirectTargetSnapshot(value),
      length: value.length,
      encodedNewline: /%0[ad]/i.test(value),
      nestedEncoding: /%[0-9a-f]{2}/i.test(value),
    }));
  const body = ["POST", "PUT", "PATCH", "DELETE"].includes(request.method)
    ? await requestBodySnapshot(request)
    : undefined;
  emit({
    event: "request.received",
    requestId,
    method: request.method,
    url: { origin: url.origin, pathname: url.pathname, query: querySnapshot(url), queryCount: [...url.searchParams].length },
    incomingRedirect: {
      present: redirectParameters.length > 0,
      parameters: redirectParameters,
      referer: request.headers.get("referer") ? (() => {
        try {
          const referer = new URL(request.headers.get("referer")!);
          return { origin: referer.origin, pathname: referer.pathname, query: querySnapshot(referer) };
        } catch { return { parseable: false }; }
      })() : null,
    },
    contentType: request.headers.get("content-type"),
    userAgent: request.headers.get("user-agent")?.slice(0, 300),
    body,
  });
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set("x-mwc-trace-id", requestId);
  const response = NextResponse.next({ request: { headers: forwardedHeaders } });
  response.headers.set("x-mwc-trace-id", requestId);
  response.headers.set("server-timing", `mwc;desc="request middleware";dur=${Date.now() - started}`);
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
