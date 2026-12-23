// GET /api/ads/captive — PUBLIC captive-portal ad slot (BR-042, RUNBOOK §43).
// The /hotspot walk-in surface: no session exists, so the slot is untargeted
// by design (same rationale as SMS_FOOTER) and every other BR-042 gate is
// enforced server-side in pickCaptivePlacements — placement ACTIVE · campaign
// LIVE · advertiser ACTIVE · effective window · budget headroom · creative
// text. The endpoint returns ALL servable creatives (weighted shuffle without
// replacement, capped) so the portal can run them as a slider when more than
// one campaign is serving. The endpoint never counts an impression itself —
// the client fetches the pixel (/api/ads/[id], rate-limited per IP+placement)
// only when a slide is actually shown, so ad-blocked viewers produce no
// billing events. No PII is returned beyond the creative text itself, and
// every URL the response can carry passes publicHttpUrlOrNull (plain http(s)
// or a platform-hosted /uploads/ads/ path) so a poisoned creative cannot
// become a browser-side fetch or an open redirect.
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { pickCaptivePlacements } from "@/lib/ad-serving";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";

// Slider cap: enough variety for the portal carousel without letting one
// heavy advertiser crowd out the whole board or bloat the public payload.
const SLIDER_LIMIT = 6;

export async function GET(req: NextRequest) {
  const response = await handle(async () => {
    // Walk-in visitors sit behind shared NAT, so the bucket is generous —
    // this caps serve-endpoint hammering, not honest portal loads.
    const pepper = process.env.HFX_PORTAL_OTP_PEPPER
      || process.env.AUTH_SECRET
      || process.env.NEXTAUTH_SECRET
      || (process.env.NODE_ENV === "production" ? "" : "myworldconnect-local-ad-captive-pepper-2026");
    if (pepper.length < 32) return ok({ ads: [], reason: "RATE_LIMIT_UNAVAILABLE" });
    const ipKey = createHmac("sha256", pepper).update(`myworldconnect:ad-captive:v1:${clientIp(req)}`).digest("hex");
    await enforceRateLimitStrict(`ads-captive:${ipKey}`, 20, 60_000);
    const picks = await pickCaptivePlacements(new Date(), SLIDER_LIMIT);
    if (!picks.length) return ok({ ads: [], reason: "NO_CAMPAIGN" });
    return ok({
      ads: picks.map((a) => ({
        placementId: a.placementId,
        campaignId: a.campaignId,
        title: a.title,
        body: a.body,
        imageUrl: a.imageUrl,
        impressionUrl: `/api/ads/${a.placementId}`,
        clickUrl: a.targetUrl ? `/api/ads/${a.placementId}/click` : null,
      })),
      reason: "OK",
    });
  });
  response.headers.set("Cache-Control", "no-store, max-age=0");
  return response;
}