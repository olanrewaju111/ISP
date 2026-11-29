// GET /api/ads/captive — PUBLIC captive-portal ad slot (BR-042, RUNBOOK §43).
// The /hotspot walk-in surface: no session exists, so the slot is untargeted
// by design (same rationale as SMS_FOOTER) and every other BR-042 gate is
// enforced server-side in pickCaptivePlacement — placement ACTIVE · campaign
// LIVE · advertiser ACTIVE · effective window · budget headroom. The endpoint
// never counts the impression itself — the client fetches the pixel
// (/api/ads/[id], rate-limited per IP+placement) only when the banner is
// actually shown, so ad-blocked viewers produce no billing events. No PII is
// returned beyond the creative text itself, and every URL the response can
// carry is stripped to plain http(s) (publicHttpUrlOrNull) so a poisoned
// creative cannot become a browser-side fetch or an open redirect.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { pickCaptivePlacement } from "@/lib/ad-serving";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    // Walk-in visitors sit behind shared NAT, so the bucket is generous —
    // this caps serve-endpoint hammering, not honest portal loads.
    await enforceRateLimit(`ads-captive:${clientIp(req)}`, 20, 60_000);
    const chosen = await pickCaptivePlacement(new Date());
    if (!chosen) return ok({ ad: null, reason: "NO_CAMPAIGN" });
    return ok({
      ad: {
        placementId: chosen.placementId,
        title: chosen.title,
        body: chosen.body,
        imageUrl: chosen.imageUrl,
        impressionUrl: `/api/ads/${chosen.placementId}`,
        clickUrl: chosen.targetUrl ? `/api/ads/${chosen.placementId}/click` : null,
      },
      reason: "OK",
    });
  });
}
