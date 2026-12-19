import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { HOTSPOT_RECONNECT_COOKIE, reconnectSecretMatches } from "@/lib/hotspot-credentials";
import { disconnectHotspotCredentialSessions } from "@/lib/hotspot-recovery";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    await enforceRateLimit(`hotspot-reconnect-revoke:${clientIp(req)}`, 10, 60_000);
    const origin = req.headers.get("origin");
    if (origin && origin !== req.nextUrl.origin) return ok({ revoked: false }, 403);
    if (req.headers.get("sec-fetch-site") === "cross-site") return ok({ revoked: false }, 403);
    const cookie = req.cookies.get(HOTSPOT_RECONNECT_COOKIE)?.value ?? "";
    const split = cookie.indexOf(".");
    const username = split > 0 ? cookie.slice(0, split) : "";
    const secret = split > 0 ? cookie.slice(split + 1) : "";
    if (!/^HFXD-[A-F0-9]{32}$/.test(username) || !secret) return ok({ revoked: true }, 200, { "Cache-Control": "no-store" });
    const existing = await db.hotspotReconnectCredential.findUnique({ where: { username } });
    if (!existing || !reconnectSecretMatches(secret, existing.secretDigest)) return ok({ revoked: true }, 200, { "Cache-Control": "no-store" });

    const now = new Date();
    const changed = await db.hotspotReconnectCredential.updateMany({
      where: { username, revokedAt: null },
      data: { revokedAt: now, revocationReason: "CUSTOMER_LOGOUT" },
    });
    let disconnectedSessions = 0;
    let disconnectPending = 0;
    if (changed.count) {
      const enforcement = await disconnectHotspotCredentialSessions([username]);
      disconnectedSessions = enforcement.disconnected;
      disconnectPending = enforcement.pending;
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
    const res = ok({ revoked: true, disconnectedSessions, disconnectPending });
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
