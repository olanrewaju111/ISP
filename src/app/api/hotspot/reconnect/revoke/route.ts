import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { HOTSPOT_RECONNECT_COOKIE } from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    await enforceRateLimit(`hotspot-reconnect-revoke:${clientIp(req)}`, 10, 60_000);
    const cookie = req.cookies.get(HOTSPOT_RECONNECT_COOKIE)?.value ?? "";
    const split = cookie.indexOf(".");
    const username = split > 0 ? cookie.slice(0, split) : "";
    if (!/^HFXD-[A-F0-9]{32}$/.test(username)) return ok({ revoked: true }, 200, { "Cache-Control": "no-store" });

    const now = new Date();
    const changed = await db.hotspotReconnectCredential.updateMany({
      where: { username, revokedAt: null },
      data: { revokedAt: now, revocationReason: "CUSTOMER_LOGOUT" },
    });
    if (changed.count) {
      await db.auditLog.create({
        data: {
          actorType: "CUSTOMER",
          actorId: null,
          actorName: "Hotspot credential holder",
          action: "HOTSPOT_CREDENTIAL_REVOKED",
          entityType: "HotspotReconnectCredential",
          entityId: username,
          afterJson: JSON.stringify({ reason: "CUSTOMER_LOGOUT" }),
          source: "captive_portal",
        },
      }).catch(() => { /* credential revocation is authoritative; audit is best effort */ });
    }
    const res = ok({ revoked: true });
    res.cookies.set(HOTSPOT_RECONNECT_COOKIE, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      expires: new Date(0),
      maxAge: 0,
    });
    return res;
  });
}
