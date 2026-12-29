// API route helpers — auth context, uniform error envelope, permission guard
import { NextRequest, NextResponse } from "next/server";
import { headers } from "next/headers";
import { SESSION_COOKIE, getSessionUser, type SessionUser } from "@/lib/auth";
import { assertPermission as assertPerm } from "@/lib/rbac";
import { logEvent, logHttpResponse } from "@/lib/observability";

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}


/** Return bounded, syntax-checked proxy metadata for security diagnostics only. */
function safeDiagnosticHeader(value: string | null, pattern: RegExp): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length <= 255 && pattern.test(normalized) ? normalized : "[invalid]";
}

/** Record the reason for rejecting a browser mutation without exposing credentials or request bodies. */
function logBrowserMutationOriginRejection(
  req: NextRequest,
  reason: "missing_origin" | "malformed_origin" | "origin_mismatch" | "cross_site_fetch",
  parsedOrigin: string | null,
): void {
  try {
    const fetchSite = req.headers.get("sec-fetch-site");
    logEvent("warn", "security", "browser_mutation_origin.rejected", {
      reason,
      method: req.method.toUpperCase(),
      originPresent: req.headers.has("origin"),
      origin: parsedOrigin,
      requestOrigin: req.nextUrl.origin,
      host: safeDiagnosticHeader(req.headers.get("host"), /^[a-z0-9.[\]:,_-]+$/i),
      forwardedHost: safeDiagnosticHeader(req.headers.get("x-forwarded-host"), /^[a-z0-9.[\]:,_-]+$/i),
      forwardedProto: safeDiagnosticHeader(req.headers.get("x-forwarded-proto"), /^[a-z, -]+$/i),
      fetchSite: fetchSite && /^(same-origin|same-site|cross-site|none)$/i.test(fetchSite) ? fetchSite.toLowerCase() : fetchSite ? "other" : null,
    });
  } catch {
    // Security diagnostics must never change the enforcement decision.
  }
}

/** Reject cross-origin browser mutations authenticated by ambient cookies.
 * Native clients authenticate with explicit bearer tokens and are not subject to this browser-only check.
 */
export function assertBrowserMutationOrigin(req: NextRequest): void {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return;
  const origin = req.headers.get("origin");
  if (!origin) {
    logBrowserMutationOriginRejection(req, "missing_origin", null);
    throw new ApiError("FORBIDDEN", "Request origin is required", 403);
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    logBrowserMutationOriginRejection(req, "malformed_origin", null);
    throw new ApiError("FORBIDDEN", "Invalid request origin", 403);
  }
  if (parsed.origin !== req.nextUrl.origin) {
    logBrowserMutationOriginRejection(req, "origin_mismatch", parsed.origin);
    throw new ApiError("FORBIDDEN", "Invalid request origin", 403);
  }
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") {
    logBrowserMutationOriginRejection(req, "cross_site_fetch", parsed.origin);
    throw new ApiError("FORBIDDEN", "Cross-site requests are not allowed", 403);
  }
}

export async function currentUser(req: NextRequest): Promise<SessionUser | null> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  return getSessionUser(token);
}

export async function requireUser(req: NextRequest): Promise<SessionUser> {
  assertBrowserMutationOrigin(req);
  const user = await currentUser(req);
  if (!user) throw new ApiError("UNAUTHENTICATED", "Authentication required", 401);
  return user;
}

export async function requirePermission(req: NextRequest, permission: string): Promise<SessionUser> {
  const user = await requireUser(req);
  try {
    assertPerm(user.role, permission);
  } catch (error) {
    try {
      logEvent("warn", "security", "authorization.permission_denied", {
        method: req.method.toUpperCase(),
        role: user.role,
        permission,
        reason: "role_permission_missing",
      });
    } catch {
      // Diagnostics must never alter authorization behavior.
    }
    throw error;
  }
  return user;
}

export { assertPermission as assertPermission } from "@/lib/rbac";

export function ok<T>(data: T, status = 200, headers?: Record<string, string>): NextResponse {
  return NextResponse.json({ ok: true, data }, { status, headers });
}

const FRIENDLY_MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: "Please sign in again to continue.",
  INVALID_CREDENTIALS: "The email or password you entered is not correct. Please try again.",
  ACCOUNT_INACTIVE: "This account is not currently active. Please contact support for help.",
  // ApiError validation messages are authored as safe, actionable field/state
  // guidance. Preserve them so the UI can explain exactly what needs fixing.
  NOT_FOUND: "We could not find the information you requested. Please check it and try again.",
  FORBIDDEN: "You do not have permission to complete this action.",
  RATE_LIMITED: "Too many attempts happened in a short time. Please wait a moment and try again.",
  INSUFFICIENT_FUNDS: "Your wallet balance is not enough for this purchase. Please fund it first.",
  NOT_SOLD: "This voucher is not ready to be loaded. Please check the code or ask the retailer.",
  ALREADY_USED: "This voucher has already been loaded and cannot be used again.",
  EXPIRED_CODE: "This voucher has expired. Please load an active voucher.",
  CODE_NOT_FOUND: "We could not find that voucher code. Please check it and try again.",
  CONCURRENT_REDEMPTION: "Another request is already loading this voucher. Please wait and check your services.",
  SERVICE_INACTIVE: "This service line is not active yet. Please contact support or choose another line.",
  PRODUCT_INACTIVE: "This plan is no longer available. Please choose another plan.",
  INTERNAL: "We could not complete your request right now. Please try again in a moment.",
};

export function friendlyApiMessage(code: string, technicalMessage?: string): string {
  return FRIENDLY_MESSAGES[code] ?? technicalMessage ?? "We could not complete your request. Please try again.";
}

export function fail(error: unknown): NextResponse {
  if (error instanceof ApiError) {
    return NextResponse.json({ ok: false, error: { code: error.code, message: friendlyApiMessage(error.code, error.message) } }, { status: error.status });
  }
  const anyErr = error as { code?: string; message?: string; status?: number };
  if (anyErr?.code && anyErr?.message && anyErr?.status) {
    return NextResponse.json({ ok: false, error: { code: anyErr.code, message: friendlyApiMessage(anyErr.code, anyErr.message) } }, { status: anyErr.status });
  }
  console.error("[api] unhandled handler failure", error instanceof Error ? error.name : "UNKNOWN");
  return NextResponse.json({ ok: false, error: { code: "INTERNAL", message: friendlyApiMessage("INTERNAL") } }, { status: 500 });
}

export async function handle(fn: () => Promise<NextResponse>): Promise<NextResponse> {
  const started = Date.now();
  // Next's request-scoped headers() is unavailable when handlers are exercised
  // directly (e.g. unit tests and non-HTTP callers). Observability must never
  // prevent the handler from running; missing request context simply means no
  // proxy correlation ID is available.
  let requestId: string | undefined;
  try {
    const candidate = (await headers()).get("x-mwc-trace-id") ?? "";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate)) requestId = candidate.toLowerCase();
  } catch {
    requestId = undefined;
  }
  let response: NextResponse;
  try {
    response = await fn();
  } catch (err) {
    response = fail(err);
  }
  if (requestId) response.headers.set("x-mwc-trace-id", requestId);
  logHttpResponse(response, { requestId, durationMs: Date.now() - started });
  return response;
}

export function num(v: string | null, dflt: number): number {
  const n = parseInt(v ?? "", 10);
  return Number.isNaN(n) ? dflt : n;
}

/**
 * List-size guard for routes that bypass listPage (raw `take` caps): a
 * caller-supplied negative number (`take=-100`) reached Prisma and 500'd.
 * Every direct `take:` cap must pass through this — floor 1, ceiling max.
 */
export function takeCap(v: string | null, dflt: number, max: number): number {
  return Math.min(Math.max(1, num(v, dflt)), max);
}

/**
 * Date-param guard: `new Date("garbage")` silently yields an Invalid Date that
 * 500s inside Prisma. Returns null for absent/invalid input so callers can
 * reject with a precise VALIDATION error instead.
 */
export function dateParam(v: string | null | undefined): Date | null {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Money guard: amounts are integer kobo end-to-end; a fractional-naira entry
 * (100.999) used to round silently to a different amount than the user typed.
 * Returns null when the value is not a finite positive 2-decimal number.
 */
export function money2dp(v: unknown): number | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  if (typeof v === "number" && !Number.isFinite(v)) return null;

  const raw = String(v).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;

  const [nairaPart, koboPart = ""] = raw.split(".");
  const nairaValue = Number(nairaPart);
  const koboValue = Number((koboPart + "00").slice(0, 2));

  if (!Number.isSafeInteger(nairaValue)) return null;

  const totalKobo = nairaValue * 100 + koboValue;
  if (
    !Number.isSafeInteger(totalKobo) ||
    totalKobo <= 0 ||
    totalKobo > 2_147_483_647
  ) {
    return null;
  }

  return totalKobo;
}

/**
 * Strict signed money parser for explicitly signed finance adjustments.
 * Positive values credit; negative values debit.
 * Returns integer kobo and rejects zero, excess precision and Int overflow.
 */
export function moneySigned2dp(v: unknown): number | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  if (typeof v === "number" && !Number.isFinite(v)) return null;

  const raw = String(v).trim();
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(raw)) return null;

  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [nairaPart, koboPart = ""] = unsigned.split(".");
  const nairaValue = Number(nairaPart);
  const koboValue = Number((koboPart + "00").slice(0, 2));

  if (!Number.isSafeInteger(nairaValue)) return null;

  const absoluteKobo = nairaValue * 100 + koboValue;
  if (
    !Number.isSafeInteger(absoluteKobo) ||
    absoluteKobo <= 0 ||
    absoluteKobo > 2_147_483_647
  ) {
    return null;
  }

  return negative ? -absoluteKobo : absoluteKobo;
}

// Central list-pagination guard (adversarial deepening round 2):
//  - page/pageSize must be sane integers: negative or zero values would push a
//    negative `skip` into Prisma (500), so they clamp instead of throwing.
//  - deep-pagination abuse (`page=999999999` -> skip ~1e11) used to reach the
//    database as an O(offset) scan; skip is now hard-capped and anything past
//    the cap degrades to the cap, so worst-case cost is one bounded scan.
//  - pageSize is clamped to a per-route cap so `pageSize=99999999` cannot dump
//    the whole table in one response.
export const MAX_PAGE_SKIP = 20_000;

export function listPage(
  rawPage: string | null,
  rawPageSize: string | null,
  defaultPageSize: number,
  maxPageSize: number,
): { page: number; pageSize: number; skip: number; take: number } {
  const pageSize = Math.min(Math.max(1, num(rawPageSize, defaultPageSize)), maxPageSize);
  const skip = Math.min((Math.max(1, num(rawPage, 1)) - 1) * pageSize, MAX_PAGE_SKIP);
  // page echoes the actually-served window, so a page beyond the skip cap is
  // coherent in the response instead of "page 999999999, skip 20000".
  const page = Math.floor(skip / pageSize) + 1;
  return { page, pageSize, skip, take: pageSize };
}
