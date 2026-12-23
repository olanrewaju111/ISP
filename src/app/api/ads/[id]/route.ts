// Ad serving — FR-ADV-004 impression ingestion.
// GET /api/ads/[id] → 1×1 transparent GIF pixel; counts the impression when the
// placement is servable (ACTIVE placement on a LIVE campaign of an ACTIVE
// advertiser, inside the effective window, with budget headroom — BR-042).
// Public (captive-portal surface). Adversarial hardening: counting is
// rate-limited per IP+placement (Redis-backed verdict limiter) and every
// counted impression writes an AdImpression event row carrying ONLY an
// anonymised daily-rotating viewer hash — no IPs, no customer identifiers.
import { NextRequest, NextResponse } from "next/server";
import { enforceRateLimitStrict, clientIp } from "@/lib/rate-limit";
import { createHmac } from "node:crypto";
import { getServable, recordImpression } from "@/lib/ad-serving";
import { requireCustomer } from "@/lib/customer-auth";

const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const pixelResponse = () => new NextResponse(PIXEL, { headers: { "Content-Type": "image/gif", "Cache-Control": "no-store" } });

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const ip = clientIp(req);
  const now = new Date();
  // Per IP+placement: 10 impressions/minute. Use a keyed digest rather than
  // putting the raw address in Redis, and fail closed when shared Redis is
  // unavailable: per-process fallback would let replicas multiply the cap.
  const pepper = process.env.HFX_PORTAL_OTP_PEPPER
    || process.env.AUTH_SECRET
    || process.env.NEXTAUTH_SECRET
    || (process.env.NODE_ENV === "production" ? "" : "myworldconnect-local-ad-impression-pepper-2026");
  if (pepper.length < 32) return pixelResponse();
  const ipKey = createHmac("sha256", pepper).update(`myworldconnect:ad-impression:v1:${ip}`).digest("hex");
  try {
    await enforceRateLimitStrict(`ad-imp:${ipKey}:${id}`, 10, 60_000);
    const servable = await getServable(id, now, "IMPRESSION");
    if (servable) {
      let consentGranted = false;
      if (servable.placement.surface === "CUSTOMER_APP") {
        try {
          const customer = await requireCustomer(req);
          consentGranted = customer.account.adConsent === true;
        } catch {
          return pixelResponse();
        }
        if (!consentGranted) return pixelResponse();
      }
      await recordImpression(servable.placement.id, servable.campaign.id, servable.placement.surface, ip, now, consentGranted);
    }
  } catch {
    // Public pixels must remain non-fatal; no event is counted on rate-limit,
    // Redis or database failure.
  }
  return pixelResponse();
}
