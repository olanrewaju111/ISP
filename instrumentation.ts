// This module is bundled for both Node.js and Edge instrumentation runtimes.
// Keep it dependency-free and Edge-compatible: do not import the Node-only
// application observability module (crypto, child_process, filesystem, etc.).
function emit(level: "info" | "error", event: string, data: Record<string, unknown> = {}) {
  // Runtime diagnostics must never replace or interrupt the request failure
  // they are intended to describe.
  try {
    const enabled = /^(1|true|yes|on)$/i.test(process.env.HFX_LOG_ENABLED ?? "false");
    const httpEnabled = /^(1|true|yes|on)$/i.test(process.env.HFX_LOG_HTTP_ENABLED ?? "true");
    if (!enabled || (event.startsWith("request.") && !httpEnabled)) return;
    const record = {
      ...data,
      timestamp: new Date().toISOString(),
      level,
      service: process.env.HFX_LOG_SERVICE ?? "myworldconnect",
      environment: process.env.NODE_ENV ?? "development",
      category: event.startsWith("request.") ? "http" : "runtime",
      event,
    };
    const line = JSON.stringify(record);
    if (level === "error") console.error(line);
    else console.log(line);
  } catch {
    // Best-effort only: logging must not alter the application response.
  }
}

// Next.js invokes this hook for uncaught route/render/handler failures.
export async function register() {
  emit("info", "instrumentation.registered", {
    runtime: process.env.NEXT_RUNTIME ?? "unknown",
  });
}

export function onRequestError(error: Error, request: {
  path: string;
  method: string;
  headers: Record<string, string>;
}, context: {
  routerKind: string;
  routePath: string;
  routeType: string;
  renderSource?: string;
}) {
  const suppliedTraceId = request.headers["x-mwc-trace-id"];
  const requestId = suppliedTraceId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedTraceId)
    ? suppliedTraceId : undefined;
  emit("error", "request.unhandled_error", {
    requestId,
    method: request.method,
    pathLength: request.path.length,
    routerKind: context.routerKind,
    routePath: context.routePath,
    routeType: context.routeType,
    renderSource: context.renderSource,
    errorName: error?.name ?? "Error",
  });
}