import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { completeHotspotRecovery } from "@/lib/hotspot-recovery";
import { HOTSPOT_RECONNECT_TTL_MS } from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const origin = req.headers.get("origin");
    if (origin && origin !== req.nextUrl.origin) throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    if (req.headers.get("sec-fetch-site") === "cross-site") throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    if (!isTrustedHotspotOrigin(req)) throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    const ip = clientIp(req);
    await enforceRateLimitStrict(`hotspot-recovery-verify:ip:${ip}`, 10, 60_000);
    const parsed = await req.json().catch(() => null);
    const body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : "";
    const subscriptionReference = typeof body.subscriptionReference === "string" ? body.subscriptionReference.trim().toUpperCase().slice(0, 48) : "";
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    const nas = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    if (!email || !subscriptionReference || !code || !mac || !nas) {
      throw new ApiError("VALIDATION", "Email, subscription reference, code and hotspot device context are required", 400);
    }
    await enforceRateLimitStrict(`hotspot-recovery-verify:email:${createHash("sha256").update(email).digest("hex")}`, 5, 60_000);
    const issued = await completeHotspotRecovery({ email, subscriptionReference, code, mac, nas, ip });
    const res = ok({ recovered: true, username: issued.username, disconnectedSessions: issued.disconnectedSessions, disconnectPending: issued.disconnectPending }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
    res.cookies.set(issued.cookieName, issued.cookieValue, {
      ...issued.cookieOptions,
      expires: new Date(Date.now() + HOTSPOT_RECONNECT_TTL_MS),
      maxAge: Math.floor(HOTSPOT_RECONNECT_TTL_MS / 1000),
    });
    return res;
  });
}
