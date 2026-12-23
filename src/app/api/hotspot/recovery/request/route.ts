import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requestHotspotRecovery } from "@/lib/hotspot-recovery";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";

export async function POST(req: NextRequest) {
  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const ip = clientIp(req);
    await enforceRateLimitStrict(`hotspot-recovery-request:ip:${ip}`, 5, 60_000);
    const parsed = await req.json().catch(() => null);
    const body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : "";
    const subscriptionReference = typeof body.subscriptionReference === "string"
      ? body.subscriptionReference.trim().toUpperCase().slice(0, 48) : "";
    if (!email || !subscriptionReference) throw new ApiError("VALIDATION", "Email and subscription reference are required", 400);
    const result = await requestHotspotRecovery({ email, subscriptionReference, ip });
    return ok(result, 202, { "Cache-Control": "no-store, private", "Pragma": "no-cache" });
  });
}
