import { createHmac } from "node:crypto";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { ensureHotspotPortalCredential } from "@/lib/hotspot-portal";
import { HOTSPOT_RECONNECT_COOKIE_OPTIONS } from "@/lib/hotspot-credentials";

export const dynamic = "force-dynamic";
const digest = (code: string) => {
  const pepper = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? "";
  if (pepper.length < 32) throw new Error("Recovery pepper unavailable");
  return createHmac("sha256", pepper).update("myworldconnect:device-rebind:v1:" + code).digest("hex");
};
const fail = (code: string, status: number) => NextResponse.json({ ok: false, error: code }, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return fail("BAD_REQUEST", 400); }
  const code = typeof body.claimCode === "string" ? body.claimCode.trim() : "";
  if (!/^[A-Za-z0-9_-]{30,40}$/.test(code)) return fail("INVALID_OR_EXPIRED_CLAIM", 400);
  try {
    const now = new Date(), claim = await db.hotspotDeviceRebindClaim.findUnique({ where: { codeDigest: digest(code) } });
    if (!claim || claim.consumedAt || claim.expiresAt <= now || claim.attempts >= 5) return fail("INVALID_OR_EXPIRED_CLAIM", 400);
    const variants = [claim.deviceMac, claim.deviceMac.replace(/:/g, "-"), claim.deviceMac.toLowerCase(), claim.deviceMac.toLowerCase().replace(/:/g, "-")];
    const session = await db.radiusSession.findFirst({
      where: { serviceId: claim.serviceId, nasDeviceId: claim.nasDeviceId, status: "ACTIVE",
        lastUpdateAt: { gte: new Date(now.getTime() - 10 * 60_000) }, callingStationId: { in: variants } },
      orderBy: { lastUpdateAt: "desc" },
    });
    if (!session) {
      await db.hotspotDeviceRebindClaim.updateMany({
        where: { id: claim.id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
        data: { attempts: { increment: 1 } },
      });
      return fail("CONNECT_TO_MY_WORLDCONNECT_AND_RETRY", 409);
    }
    const sub = await db.subscription.findUnique({ where: { id: claim.subscriptionId },
      select: { reference: true, status: true, expiryTime: true, service: { select: { nasDevice: { select: { code: true, status: true } } } } } });
    if (!sub || sub.status !== "ACTIVE" || (sub.expiryTime && sub.expiryTime <= now) || !sub.service.nasDevice || sub.service.nasDevice.status !== "ONLINE") return fail("SUBSCRIPTION_NOT_ELIGIBLE", 409);
    // Atomically consume the one-time claim before issuing any bearer credential.
    // A concurrent replay can therefore never receive a second credential.
    const consumed = await db.hotspotDeviceRebindClaim.updateMany({
      where: { id: claim.id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } }, data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) return fail("INVALID_OR_EXPIRED_CLAIM", 409);
    const credential = await ensureHotspotPortalCredential({ subscriptionReference: sub.reference, deviceMac: claim.deviceMac, nasCode: sub.service.nasDevice.code });
    if (!credential) return fail("CREDENTIAL_ISSUANCE_FAILED", 409);
    const jar = await cookies();
    jar.set(credential.cookieName, credential.cookieValue, { ...HOTSPOT_RECONNECT_COOKIE_OPTIONS, expires: credential.expiresAt });
    return NextResponse.json({ ok: true, message: "Device recovery completed. Automatic reconnection is enabled." }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[hotspot-device-rebind-claim] failed", e instanceof Error ? e.message.slice(0, 120) : "UNKNOWN");
    return fail("RECOVERY_UNAVAILABLE", 503);
  }
}
