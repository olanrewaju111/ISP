import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { requestHotspotRecovery } from "@/lib/hotspot-recovery";
import { normalizeMac } from "@/lib/hotspot";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ip = clientIp(req);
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
  });
}
