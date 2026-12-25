import { logEvent } from "@/lib/observability";

// Next.js invokes this hook for uncaught route/render/handler failures.
export async function register() {
  logEvent("info", "runtime", "instrumentation.registered", {
    nodeVersion: process.version,
    runtime: process.env.NEXT_RUNTIME ?? "nodejs",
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
  logEvent("error", "http", "request.unhandled_error", {
    method: request.method,
    path: request.path,
    routerKind: context.routerKind,
    routePath: context.routePath,
    routeType: context.routeType,
    renderSource: context.renderSource,
    error,
  });
}
