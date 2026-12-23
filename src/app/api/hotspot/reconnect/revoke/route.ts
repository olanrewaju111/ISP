import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { HOTSPOT_RECONNECT_COOKIE, reconnectSecretMatches } from "@/lib/hotspot-credentials";
import { disconnectHotspotCredentialSessions } from "@/lib/hotspot-recovery";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";

export async function POST(req: NextRequest) {
  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    await enforceRateLimitStrict(`hotspot-reconnect-revoke:${clientIp(req)}`, 10, 60_000);

    const cookie = req.cookies.get(HOTSPOT_RECONNECT_COOKIE)?.value ?? "";
    const split = cookie.indexOf(".");
    const username = split > 0 ? cookie.slice(0, split) : "";
    const secret = split > 0 ? cookie.slice(split + 1) : "";
    let revoked = false;
    let disconnectedSessions = 0;
    let disconnectPending = 0;

    if (/^HFXD-[A-F0-9]{32}$/.test(username) && secret) {
      const existing = await db.hotspotReconnectCredential.findUnique({ where: { username } });
      if (existing && reconnectSecretMatches(secret, existing.secretDigest)) {
        revoked = true;
        const now = new Date();
        const changed = await db.hotspotReconnectCredential.updateMany({
          where: { username, revokedAt: null },
          data: { revokedAt: now, revocationReason: "CUSTOMER_LOGOUT" },
        });
        // Retry disconnect on repeated revoke calls even if the credential
        // was already marked revoked by an earlier request whose CoA timed out.
        try {
          const enforcement = await disconnectHotspotCredentialSessions([username]);
          disconnectedSessions = enforcement.disconnected;
          disconnectPending = enforcement.pending;
        } catch {
          // The credential is revoked regardless; expose the disconnect as pending.
          disconnectPending = 1;
        }
        if (changed.count) {
          await db.auditLog.create({
            data: {
              actorType: "CUSTOMER",
              actorId: null,
              actorName: "Hotspot credential holder",
              action: "HOTSPOT_CREDENTIAL_REVOKED",
              entityType: "HotspotReconnectCredential",
              entityId: username,
              afterJson: JSON.stringify({ reason: "CUSTOMER_LOGOUT", disconnectedSessions, disconnectPending }),
              source: "captive_portal",
            },
          }).catch(() => { /* credential revocation is authoritative; audit is best effort */ });
        }
      }
    }

    const res = ok({ revoked, disconnectedSessions, disconnectPending }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
    res.cookies.set(HOTSPOT_RECONNECT_COOKIE, "", {
      httpOnly: true,
      secure: process.env.AUTH_COOKIE_SECURE === "true",
      sameSite: "lax",
      path: "/",
      domain: process.env.HFX_COOKIE_DOMAIN?.trim() || ".int.myworldconnect.com",
      expires: new Date(0),
      maxAge: 0,
    });
    return res;
  });
}
