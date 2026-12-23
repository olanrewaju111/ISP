import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { cleanupOrphanedAdCreatives } from "@/lib/ad-creative-cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/ad-creative-cleanup
 * Private scheduler only. Deletes only generated, unreferenced WebP assets
 * older than the 30-day operator-upload grace period.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (
    secret.length < 32
    || supplied.length !== secret.length
    || !timingSafeEqual(Buffer.from(supplied), Buffer.from(secret))
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await cleanupOrphanedAdCreatives();
    return NextResponse.json({ ok: true, ...result });
  } catch {
    return NextResponse.json({ error: "Advertising creative cleanup temporarily unavailable" }, { status: 503 });
  }
}
