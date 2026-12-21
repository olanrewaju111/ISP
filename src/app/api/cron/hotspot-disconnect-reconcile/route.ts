import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runHotspotDisconnectJobProcessor } from "@/lib/hotspot-recovery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/hotspot-disconnect-reconcile
 * Invoke from the trusted scheduler with:
 *   Authorization: Bearer $HOTSPOT_ENFORCEMENT_CRON_SECRET
 * Jobs remain durable if the scheduler or NAS is unavailable.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 32 || supplied.length !== secret.length ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(secret))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rawLimit = Number(new URL(req.url).searchParams.get("limit") ?? "25");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
  try {
    const result = await runHotspotDisconnectJobProcessor(limit);
    return NextResponse.json({ ok: true, ...result });
  } catch {
    return NextResponse.json({ error: "Disconnect reconciliation temporarily unavailable" }, { status: 503 });
  }
}
