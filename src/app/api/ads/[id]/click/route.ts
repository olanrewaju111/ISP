// Ad click tracking — FR-ADV-004.
// GET /api/ads/[id]/click → 302 redirect to the placement targetUrl; counts the
// click when the placement is servable (BR-042 gates: ACTIVE/LIVE/window/
// budget). Adversarial hardening: rate-limited per IP+placement (click fraud),
// and the target is re-checked against the public-host guard at dispatch time
// so a placement created before the guard (or edited out-of-band) can never
// 302 captive-portal traffic to an internal target. Click events carry only an
// anonymised viewer hash + the CPC revenue accrual (billing trail).
import { NextRequest, NextResponse } from "next/server";
import { rateLimitAsync, clientIp } from "@/lib/rate-limit";
import { checkPublicHttpUrl } from "@/lib/url-guard";
import { getServable, recordClick } from "@/lib/ad-serving";

const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const pixelResponse = () => new NextResponse(PIXEL, { headers: { "Content-Type": "image/gif", "Cache-Control": "no-store" } });

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const ip = clientIp(req);
  const now = new Date();
  // Per IP+placement: 5 clicks/minute — a human revisits an ad rarely.
  const verdict = await rateLimitAsync(`ad-click:${ip}:${id}`, 5, 60_000);
  if (verdict.ok) {
    const servable = await getServable(id, now, "CLICK");
    if (servable) {
      const { placement, campaign } = servable;
      const revenue = campaign.pricingModel === "CPC" ? campaign.cpcKobo ?? 0 : 0;
      if (placement.targetUrl) {
        const target = placement.targetUrl.startsWith("http") ? placement.targetUrl : `https://${placement.targetUrl}`;
        // Dispatch-time re-check of the stored target (open-redirect defence).
        const ok = await checkPublicHttpUrl(target);
        if (ok.allowed) {
          await recordClick(placement.id, campaign.id, ip, now, revenue);
          return NextResponse.redirect(target, 302);
        }
        return pixelResponse(); // stored target no longer public — never redirect
      }
      await recordClick(placement.id, campaign.id, ip, now, revenue);
    }
  }
  return pixelResponse();
}
