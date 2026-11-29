// API route helpers — auth context, uniform error envelope, permission guard
import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, getSessionUser, type SessionUser } from "@/lib/auth";
import { assertPermission as assertPerm } from "@/lib/rbac";

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function currentUser(req: NextRequest): Promise<SessionUser | null> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  return getSessionUser(token);
}

export async function requireUser(req: NextRequest): Promise<SessionUser> {
  const user = await currentUser(req);
  if (!user) throw new ApiError("UNAUTHENTICATED", "Authentication required", 401);
  return user;
}

export async function requirePermission(req: NextRequest, permission: string): Promise<SessionUser> {
  const user = await requireUser(req);
  assertPerm(user.role, permission);
  return user;
}

export { assertPermission as assertPermission } from "@/lib/rbac";

export function ok<T>(data: T, status = 200, headers?: Record<string, string>): NextResponse {
  return NextResponse.json({ ok: true, data }, { status, headers });
}

export function fail(error: unknown): NextResponse {
  if (error instanceof ApiError) {
    return NextResponse.json({ ok: false, error: { code: error.code, message: error.message } }, { status: error.status });
  }
  const anyErr = error as { code?: string; message?: string; status?: number };
  if (anyErr?.code && anyErr?.message && anyErr?.status) {
    return NextResponse.json({ ok: false, error: { code: anyErr.code, message: anyErr.message } }, { status: anyErr.status });
  }
  console.error("[api]", error);
  return NextResponse.json({ ok: false, error: { code: "INTERNAL", message: "Internal server error" } }, { status: 500 });
}

export async function handle(fn: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await fn();
  } catch (err) {
    return fail(err);
  }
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
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const kobo = n * 100;
  if (Math.abs(Math.round(kobo) - kobo) > 1e-6) return null;
  return Math.round(kobo);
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
