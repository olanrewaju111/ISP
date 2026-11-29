// Ad serving — FR-ADV-004 impression ingestion.
// GET /api/ads/[id] → 1×1 transparent GIF pixel; counts the impression when the
// placement is servable (ACTIVE placement on a LIVE campaign of an ACTIVE
// advertiser, inside the effective window, with budget headroom — BR-042).
// Public (captive-portal surface). Adversarial hardening: counting is
// rate-limited per IP+placement (Redis-backed verdict limiter) and every
// counted impression writes an AdImpression event row carrying ONLY an
// anonymised daily-rotating viewer hash — no IPs, no customer identifiers.
import { NextRequest, NextResponse } from "next/server";
import { rateLimitAsync, clientIp } from "@/lib/rate-limit";
import { getServable, recordImpression } from "@/lib/ad-serving";

const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const pixelResponse = () => new NextResponse(PIXEL, { headers: { "Content-Type": "image/gif", "Cache-Control": "no-store" } });

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const ip = clientIp(req);
  const now = new Date();
  // Per IP+placement: 10 impressions/minute — captive portals legitimately poll
  // a handful of times, impression farms do not. Rate-limited hits still get
  // the pixel but never count an event (ad-billing fraud guard).
  const verdict = await rateLimitAsync(`ad-imp:${ip}:${id}`, 10, 60_000);
  if (verdict.ok) {
    const servable = await getServable(id, now, "IMPRESSION");
    if (servable) await recordImpression(servable.placement.id, servable.campaign.id, servable.placement.surface, ip, now);
  }
  return pixelResponse();
}
