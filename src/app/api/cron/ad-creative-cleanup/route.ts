import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { cleanupOrphanedAdCreatives } from "@/lib/ad-creative-cleanup";
import { logEvent } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/ad-creative-cleanup
 * Private scheduler only. Deletes only generated, unreferenced WebP assets
 * older than the 30-day operator-upload grace period.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  const runId = randomUUID();
  logEvent("info", "cron", "ad-creative-cleanup.started", { runId, method: req.method, path: req.nextUrl.pathname });
  const secret = process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const suppliedBytes = Buffer.from(supplied, "utf8");
  const secretBytes = Buffer.from(secret, "utf8");
  if (
    secretBytes.length < 32
    || suppliedBytes.length !== secretBytes.length
    || !timingSafeEqual(suppliedBytes, secretBytes)
  ) {
    logEvent("warn", "cron", "ad-creative-cleanup.unauthorized", { runId, durationMs: Date.now() - started });
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await cleanupOrphanedAdCreatives();
    logEvent("info", "cron", "ad-creative-cleanup.completed", { runId, durationMs: Date.now() - started, result });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    logEvent("error", "cron", "ad-creative-cleanup.failed", { runId, durationMs: Date.now() - started, errorName: error instanceof Error ? error.name : "UNKNOWN" });
    return NextResponse.json({ error: "Advertising creative cleanup temporarily unavailable" }, { status: 503 });
  }
}
