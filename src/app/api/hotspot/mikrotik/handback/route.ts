import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ApiError, handle, ok } from "@/lib/api";
import { connectVoucher, normalizeMac } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

/**
 * Public RouterOS hand-back endpoint. It revalidates the voucher/device/NAS
 * through connectVoucher, then returns a one-challenge CHAP response for the
 * browser to POST to the trusted NAS login endpoint. Cleartext credentials
 * are never put in a redirect URL.
 *
 * IMPORTANT: successful and failed responses use the same { ok, data/error }
 * envelope as the shared client-side API helper expects.
 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const caller = clientIp(req);
    // Shared Starlink egress: broad IP ceiling plus isolated device/NAS buckets.
    await enforceRateLimit(`mikrotik-chap:ip:${caller}`, 6000, 60_000);

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      throw new ApiError("BAD_JSON", "Request body must be a JSON object", 400);
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    const ip = typeof body.ip === "string" ? body.ip.trim().slice(0, 45) : "";
    const nas = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
    const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
    const dst = typeof body.dst === "string" ? safeBrowsingTarget(body.dst) : null;

    if (!/^HFXV-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code)) {
      throw new ApiError("INVALID_CODE", "Voucher code is invalid", 422);
    }
    const canonicalMac = normalizeMac(mac);
    if (!canonicalMac || isIP(ip) === 0 || !nas) {
      throw new ApiError("MISSING_NAS_CONTEXT", "MikroTik device context is incomplete", 422);
    }
    if (!/^[0-9a-fA-F]{2}$/.test(chapIdHex) || !/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
      throw new ApiError("INVALID_CHAP_CHALLENGE", "RouterOS CHAP challenge is invalid", 422);
    }

    const voucherKey = createHash("sha256").update(code).digest("hex");
    // Per-caller voucher throttling prevents a remote client from exhausting a global voucher bucket for the legitimate device.\n    await enforceRateLimit(`mikrotik-chap:voucher:${voucherKey}:ip:${caller}`, 5, 60_000);
    await enforceRateLimit(`mikrotik-chap:device:${nas.toUpperCase()}:${canonicalMac}`, 20, 60_000);

    // Revalidate voucher, device and registered NAS before trusting the POST
    // destination. The browser cannot nominate an arbitrary router endpoint.
    const verified = await connectVoucher({ code, mac: canonicalMac, ip, nas, dst });
    if (verified.redirect.adapter !== "MIKROTIK" || !verified.redirect.url) {
      throw new ApiError("MIKROTIK_NAS_NOT_REGISTERED", "Registered MikroTik hotspot was not found", 422);
    }

    const trustedLogin = new URL(verified.redirect.url);
    trustedLogin.pathname = "/login";
    trustedLogin.search = "";
    trustedLogin.hash = "";

    const password = routerOsChapResponse({ password: code, chapIdHex, chapChallengeHex });
    return ok({
      actionUrl: trustedLogin.toString(),
      username: code,
      password,
      dst: dst ?? "",
      popup: "true",
    }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
  });
}
