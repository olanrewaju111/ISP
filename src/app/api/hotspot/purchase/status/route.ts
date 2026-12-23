// GET /api/hotspot/purchase/status?ref=PAY-000123&token=<32-hex> — PUBLIC
// buyer-authenticated status poll for a captive-portal online purchase.
//
// Disclosure discipline: payment references are sequential (PAY-000001…) and
// therefore guessable, while the response on SUCCESS carries the FULL voucher
// code. Authentication is the 128-bit purchase token minted at initiation and
// stored as the payment's FR-PAY-004 idempotency key — an unknown reference and
// a wrong token both surface the same generic 404, and the poll is rate-limited
// so token fishing cannot run wide. On SUCCESSFUL the activation is guaranteed
// (self-heal): a crash between the verified credit and the stock sale resolves
// here instead of stranding a paid buyer.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { portalPurchaseStatus } from "@/lib/hotspot-purchase";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ip = clientIp(req);
    await enforceRateLimitStrict(`hotspot-poll:${ip}`, 60, 60_000);
    const sp = req.nextUrl.searchParams;
    const result = await portalPurchaseStatus({
      reference: sp.get("ref") ?? "",
      token: sp.get("token") ?? "",
    });
    return ok(result);
  });
}
