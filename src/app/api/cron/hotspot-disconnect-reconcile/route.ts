import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runHotspotDisconnectJobProcessor } from "@/lib/hotspot-recovery";
import { logEvent } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/hotspot-disconnect-reconcile
 * Invoke from the trusted scheduler with:
 *   Authorization: Bearer $HOTSPOT_ENFORCEMENT_CRON_SECRET
 * Jobs remain durable if the scheduler or NAS is unavailable.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  const runId = randomUUID();
  logEvent("info", "cron", "hotspot-disconnect-reconcile.started", { runId, method: req.method, path: req.nextUrl.pathname });
  const secret = process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const suppliedBytes = Buffer.from(supplied, "utf8");
  const secretBytes = Buffer.from(secret, "utf8");
  if (secretBytes.length < 32 || suppliedBytes.length !== secretBytes.length ||
      !timingSafeEqual(suppliedBytes, secretBytes)) {
    logEvent("warn", "cron", "hotspot-disconnect-reconcile.unauthorized", { runId, durationMs: Date.now() - started });
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rawLimit = Number(new URL(req.url).searchParams.get("limit") ?? "25");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
  try {
    const result = await runHotspotDisconnectJobProcessor(limit);
    logEvent("info", "cron", "hotspot-disconnect-reconcile.completed", { runId, limit, durationMs: Date.now() - started, result });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    logEvent("error", "cron", "hotspot-disconnect-reconcile.failed", { runId, limit, durationMs: Date.now() - started, errorName: error instanceof Error ? error.name : "UNKNOWN" });
    return NextResponse.json({ error: "Disconnect reconciliation temporarily unavailable" }, { status: 503 });
  }
}
