// Ad click tracking — FR-ADV-004.
// GET /api/ads/[id]/click → 302 redirect to the placement targetUrl; counts the
// click when the placement is servable (BR-042 gates: ACTIVE/LIVE/window/
// budget). Adversarial hardening: rate-limited per IP+placement (click fraud),
// and the target is re-checked against the public-host guard at dispatch time
// so a placement created before the guard (or edited out-of-band) can never
// 302 captive-portal traffic to an internal target. Click events carry only an
// anonymised viewer hash + the CPC revenue accrual (billing trail).
import { createHmac } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { enforceRateLimitStrict, clientIp } from "@/lib/rate-limit";
import { checkPublicHttpUrl } from "@/lib/url-guard";
import { getServable, recordClick } from "@/lib/ad-serving";
import { requireCustomer } from "@/lib/customer-auth";
import { logHttpResponse, logEvent } from "@/lib/observability";

const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const pixelResponse = () => new NextResponse(PIXEL, { headers: { "Content-Type": "image/gif", "Cache-Control": "no-store" } });

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const started = Date.now();
  const { id } = await ctx.params;
  logEvent("info", "http", "incoming.redirect_request", { method: req.method, path: req.nextUrl.pathname, requestUrl: req.nextUrl.toString(), placementId: id });
  const ip = clientIp(req);
  const now = new Date();
  // Per IP+placement: 5 clicks/minute. HMAC the address so Redis does not
  // retain raw client IPs; fail closed so Redis outages cannot enable CPC fraud.
  const pepper = process.env.HFX_PORTAL_OTP_PEPPER
    || process.env.AUTH_SECRET
    || process.env.NEXTAUTH_SECRET
    || (process.env.NODE_ENV === "production" ? "" : "myworldconnect-local-ad-click-pepper-2026");
  if (pepper.length < 32) return pixelResponse();
  const ipKey = createHmac("sha256", pepper).update(`myworldconnect:ad-click:v1:${ip}`).digest("hex");
  try {
    await enforceRateLimitStrict(`ad-click:${ipKey}:${id}`, 5, 60_000);
  } catch {
    return pixelResponse();
  }

  try {
    const servable = await getServable(id, now, "CLICK");
    if (servable) {
      const { placement, campaign } = servable;
      let consentGranted = false;
      if (placement.surface === "CUSTOMER_APP") {
        try {
          const customer = await requireCustomer(req);
          consentGranted = customer.account.adConsent === true;
        } catch {
          return pixelResponse();
        }
        if (!consentGranted) return pixelResponse();
      }
      if (placement.targetUrl) {
        const target = /^https?:\/\//i.test(placement.targetUrl) ? placement.targetUrl : `https://${placement.targetUrl}`;
        // Dispatch-time re-check of the stored target (open-redirect defence).
        const ok = await checkPublicHttpUrl(target);
        if (ok.allowed) {
          const recorded = await recordClick(placement.id, campaign.id, ip, now, undefined, consentGranted);
          if (recorded) {
            const response = NextResponse.redirect(target, 302);
            response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
            response.headers.set("Referrer-Policy", "no-referrer");
            logHttpResponse(response, { route: "/api/ads/[id]/click", placementId: id, durationMs: Date.now() - started });
            return response;
          }
          return pixelResponse();
        }
        return pixelResponse(); // stored target no longer public — never redirect
      }
    }
  } catch {
    // Tracking is best-effort for the browser: never redirect when the
    // atomic billing write could not be confirmed, and never leak DB errors.
    return pixelResponse();
  }
  return pixelResponse();
}
