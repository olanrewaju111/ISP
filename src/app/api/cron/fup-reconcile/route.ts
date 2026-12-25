import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runFupSweep } from "@/lib/fup";
import { logEvent } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/fup-reconcile
 * Re-evaluate all active subscriptions periodically. This durable catch-up path
 * recovers FUP threshold enforcement if the post-commit evaluateFup call failed
 * after RADIUS usage had already committed.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  const runId = randomUUID();
  logEvent("info", "cron", "fup-reconcile.started", { runId, method: req.method, path: req.nextUrl.pathname });
  const secret = process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const suppliedBytes = Buffer.from(supplied, "utf8");
  const secretBytes = Buffer.from(secret, "utf8");
  if (secretBytes.length < 32 || suppliedBytes.length !== secretBytes.length ||
      !timingSafeEqual(suppliedBytes, secretBytes)) {
    logEvent("warn", "cron", "fup-reconcile.unauthorized", { runId, durationMs: Date.now() - started });
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const result = await runFupSweep();
    logEvent("info", "cron", "fup-reconcile.completed", { runId, durationMs: Date.now() - started, result });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    logEvent("error", "cron", "fup-reconcile.failed", { runId, durationMs: Date.now() - started, errorName: error instanceof Error ? error.name : "UNKNOWN" });
    return NextResponse.json({ error: "FUP reconciliation temporarily unavailable" }, { status: 503 });
  }
}
