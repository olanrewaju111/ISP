import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runFupSweep } from "@/lib/fup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/fup-reconcile
 * Re-evaluate all active subscriptions periodically. This durable catch-up path
 * recovers FUP threshold enforcement if the post-commit evaluateFup call failed
 * after RADIUS usage had already committed.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 32 || supplied.length !== secret.length ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(secret))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const result = await runFupSweep();
    return NextResponse.json({ ok: true, ...result });
  } catch {
    return NextResponse.json({ error: "FUP reconciliation temporarily unavailable" }, { status: 503 });
  }
}
