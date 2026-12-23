// POST /api/hotspot/purchase — PUBLIC online plan purchase for the captive portal.
//
// The "no agent nearby" half of the portal (companion to /api/hotspot/connect):
// the visitor picks a plan from the board, the platform charges the SERVER
// retail price through the payment adapter (real Flutterwave hosted checkout
// when keys are configured, clearly-labelled simulation otherwise) and, once
// the money is VERIFIED settled, sells one unit of central stock to the
// walk-in account. The voucher code itself is only ever disclosed to the
// holder of the purchase token via GET (see portal-purchase status route).
//
// Public-surface hygiene mirrors /api/hotspot/connect:
//   - rate limits per caller IP (5 purchases/min) and per (IP, plan) pair
//     (3/min) so the buy button cannot be abused as a payment-initiation
//     amplifier against the provider;
//   - no caller-supplied amount — the price comes from the product row;
//   - lifecycle/stock outcomes are explained messages, never raw 500s.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { initiatePortalPurchase } from "@/lib/hotspot-purchase";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const ip = clientIp(req);
    await enforceRateLimitStrict(`hotspot-buy:${ip}`, 5, 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const planCode = str(body.planCode, 60) ?? "";
    // Tighter per-plan bucket: a repeated single plan stalls after 3 — an
    // initiator hammering one plan cannot spam provider sessions either.
    await enforceRateLimitStrict(`hotspot-buy:${ip}:${planCode.slice(0, 20)}`, 3, 60_000);
    const origin = process.env.HFX_PUBLIC_BASE_URL ? new URL(process.env.HFX_PUBLIC_BASE_URL).origin : req.nextUrl.origin;
    // Provider redirect lands back on the portal page itself, preserving the
    // NAS context and carrying the buyer's ref+token for the status poll.
    const redirectUrl = `${origin}/hotspot`;
    const result = await initiatePortalPurchase({
      planCode,
      mac: str(body.mac, 40),
      ip: str(body.ip, 45),
      nas: str(body.nas, 60),
      redirectUrl,
      // Optional walk-in promo code — validated server-side; when omitted the
      // best eligible auto-apply promotion is chosen by the server.
      promoCode: str(body.promoCode, 40),
    });
    return ok(result, 201);
  });
}
