import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { completeHotspotRecovery } from "@/lib/hotspot-recovery";
import { normalizeMac } from "@/lib/hotspot";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ip = clientIp(req);
    await enforceRateLimit("hotspot-recovery-verify:ip:" + ip, 10, 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 200) : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!email || !mac || !code) throw new ApiError("VALIDATION", "email, mac and code are required", 400);
    await enforceRateLimit("hotspot-recovery-verify:email:" + email, 5, 15 * 60_000);
    const deviceKey = normalizeMac(mac);
    if (deviceKey) await enforceRateLimit("hotspot-recovery-verify:device:" + deviceKey, 5, 15 * 60_000);
    const credential = await completeHotspotRecovery(email, mac, code);
    return ok({
      credential,
      message: "Save this device credential securely. The password is shown only once.",
    }, 200, { "Cache-Control": "no-store, private", "Pragma": "no-cache" });
  });
}
