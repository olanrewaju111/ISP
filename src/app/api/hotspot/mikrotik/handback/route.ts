import { NextRequest, NextResponse } from "next/server";
import { connectVoucher } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

/**
 * Public RouterOS hand-back endpoint. It revalidates the voucher/device/NAS
 * through connectVoucher, then returns a one-challenge CHAP response for the
 * browser to POST to the trusted NAS login endpoint. Cleartext credentials
 * are never put in a redirect URL.
 */
export async function POST(req: NextRequest) {
  const caller = clientIp(req);
  await enforceRateLimit(`mikrotik-chap:${caller}`, 10, 60_000);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "BAD_JSON" }, { status: 400 });
  }

  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
  const ip = typeof body.ip === "string" ? body.ip.trim().slice(0, 45) : "";
  const nas = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
  const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
  const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
  const dst = typeof body.dst === "string" ? safeBrowsingTarget(body.dst) : null;

  if (!/^HFXV-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code)) {
    return NextResponse.json({ error: "INVALID_CODE" }, { status: 422 });
  }
  if (!mac || !ip || !nas) {
    return NextResponse.json({ error: "MISSING_NAS_CONTEXT" }, { status: 422 });
  }
  if (!/^[0-9a-fA-F]{2}$/.test(chapIdHex) || !/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
    return NextResponse.json({ error: "INVALID_CHAP_CHALLENGE" }, { status: 422 });
  }

  await enforceRateLimit(`mikrotik-chap:${caller}:${code.slice(0, 9)}`, 5, 60_000);

  try {
    // This is intentionally a second validation after /api/hotspot/connect.
    // It ensures the hand-back is still bound to the same voucher, device and
    // registered NAS; a caller cannot nominate an arbitrary POST destination.
    const verified = await connectVoucher({ code, mac, ip, nas, dst });
    if (verified.redirect.adapter !== "MIKROTIK" || !verified.redirect.url) {
      return NextResponse.json({ error: "MIKROTIK_NAS_NOT_REGISTERED" }, { status: 422 });
    }

    const trustedLogin = new URL(verified.redirect.url);
    trustedLogin.pathname = "/login";
    trustedLogin.search = "";
    trustedLogin.hash = "";

    const password = routerOsChapResponse({ password: code, chapIdHex, chapChallengeHex });
    return NextResponse.json({
      actionUrl: trustedLogin.toString(),
      username: code,
      password,
      dst: dst ?? "",
      popup: "true",
    }, {
      headers: {
        "Cache-Control": "no-store, private",
        "Pragma": "no-cache",
      },
    });
  } catch (error) {
    const e = error as { message?: string; status?: number };
    return NextResponse.json(
      { error: "HAND_BACK_REJECTED", message: e?.message ?? "Could not validate the voucher hand-back" },
      { status: typeof e?.status === "number" ? e.status : 422 },
    );
  }
}
