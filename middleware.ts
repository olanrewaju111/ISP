import { NextRequest, NextResponse } from "next/server";

const SECRET_KEY = /(authorization|cookie|password|passwd|secret|token|api.?key|private.?key|credential|voucher|otp|chap|signature|session)/i;

function querySnapshot(url: URL) {
  return [...url.searchParams.entries()].slice(0, 100).map(([key, value]) => ({
    key,
    value: SECRET_KEY.test(key) ? "[REDACTED]" : value.slice(0, 2048),
    length: value.length,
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
  if (contentLength > 65536) return { captured: false, reason: "body_over_64kb", contentLength };
  try {
    if (contentType.includes("application/json")) {
      const body = await request.clone().json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return { bodyType: typeof body };
      return Object.fromEntries(Object.entries(body as Record<string, unknown>).slice(0, 100).map(([key, value]) => [
        key,
        SECRET_KEY.test(key) ? "[REDACTED]" : typeof value === "string" ? value.slice(0, 2048) : Array.isArray(value) ? { type: "array", count: value.length } : value && typeof value === "object" ? "[NESTED_OBJECT]" : value,
      ]));
    }
    if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data")) {
      const form = await request.clone().formData();
      const values: Record<string, unknown> = {};
      let count = 0;
      for (const [key, value] of form.entries()) {
        if (count++ >= 100) break;
        values[key] = SECRET_KEY.test(key)
          ? "[REDACTED]"
          : typeof value === "string"
            ? value.slice(0, 2048)
            : { file: true, name: value.name, type: value.type, size: value.size };
      }
      return values;
    }
    return { captured: false, reason: "unsupported_content_type" };
  } catch {
    return { captured: false, reason: "body_unavailable_or_unparseable" };
  }
}

export async function middleware(request: NextRequest) {
  const started = Date.now();
  const url = request.nextUrl;
  const requestId = request.headers.get("x-mwc-trace-id") ?? crypto.randomUUID();
  const body = ["POST", "PUT", "PATCH", "DELETE"].includes(request.method)
    ? await requestBodySnapshot(request)
    : undefined;
  emit({
    event: "request.received",
    requestId,
    method: request.method,
    url: { origin: url.origin, pathname: url.pathname, query: querySnapshot(url), queryCount: [...url.searchParams].length },
    contentType: request.headers.get("content-type"),
    userAgent: request.headers.get("user-agent")?.slice(0, 300),
    body,
  });
  const response = NextResponse.next();
  response.headers.set("x-mwc-trace-id", requestId);
  response.headers.set("server-timing", `mwc;desc="request middleware";dur=${Date.now() - started}`);
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
