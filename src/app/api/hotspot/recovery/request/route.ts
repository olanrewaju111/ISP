import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
<<<<<<< HEAD
import { requestHotspotRecovery } from "@/lib/hotspot-recovery";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
=======
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { requestHotspotRecovery } from "@/lib/hotspot-recovery";
import { normalizeMac } from "@/lib/hotspot";
>>>>>>> origin/main

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ip = clientIp(req);
<<<<<<< HEAD
    await enforceRateLimit(`hotspot-recovery-request:ip:${ip}`, 5, 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : "";
    const subscriptionReference = typeof body.subscriptionReference === "string"
      ? body.subscriptionReference.trim().toUpperCase().slice(0, 48) : "";
    if (!email || !subscriptionReference) throw new ApiError("VALIDATION", "Email and subscription reference are required", 400);
    await enforceRateLimit(`hotspot-recovery-request:email:${email}`, 3, 60 * 60_000);
    const result = await requestHotspotRecovery({ email, subscriptionReference, ip });
    return ok(result, 202, { "Cache-Control": "no-store, private", "Pragma": "no-cache" });
=======
    await enforceRateLimit("hotspot-recovery-request:ip:" + ip, 5, 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 200) : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    if (email) await enforceRateLimit("hotspot-recovery-request:email:" + email, 3, 60 * 60_000);
    const deviceKey = normalizeMac(mac);
    if (deviceKey) await enforceRateLimit("hotspot-recovery-request:device:" + deviceKey, 3, 60 * 60_000);
    await requestHotspotRecovery(email, mac);
    // Deliberately identical whether the account/device exists or not.
    return ok({ accepted: true, message: "If the registered account and device match, a recovery code will be sent to the verified contact." }, 202, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
>>>>>>> origin/main
  });
}
