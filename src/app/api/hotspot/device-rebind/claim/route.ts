import { createHmac } from "node:crypto";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { ensureHotspotPortalCredential } from "@/lib/hotspot-portal";
import { HOTSPOT_RECONNECT_COOKIE_OPTIONS } from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { rebindClaimCodeFormatValid, rebindClaimUsable } from "@/lib/hotspot-device-rebind";

export const dynamic = "force-dynamic";

const digest = (code: string) => {
  const pepper = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? "";
  if (pepper.length < 32) throw new Error("Recovery pepper unavailable");
  return createHmac("sha256", pepper).update("myworldconnect:device-rebind:v1:" + code).digest("hex");
};

const fail = (code: string, status: number) => NextResponse.json(
  { ok: false, error: code },
  { status, headers: { "Cache-Control": "no-store" } },
);

export async function POST(req: NextRequest) {
  if (!isTrustedHotspotOrigin(req)) return fail("FORBIDDEN", 403);
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  try {
    await enforceRateLimitStrict(`hotspot-device-rebind-claim:${clientIp(req)}`, 10, 60_000);
  } catch (error) {
    const status = (error as { status?: number }).status === 429 ? 429 : 503;
    return fail(status === 429 ? "RATE_LIMITED" : "RATE_LIMIT_UNAVAILABLE", status);
  }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return fail("BAD_REQUEST", 400); }
  const code = typeof body.claimCode === "string" ? body.claimCode.trim() : "";
  if (!rebindClaimCodeFormatValid(code)) return fail("INVALID_OR_EXPIRED_CLAIM", 400);

  try {
    const now = new Date();
    const claim = await db.hotspotDeviceRebindClaim.findUnique({ where: { codeDigest: digest(code) } });
    if (!claim || !rebindClaimUsable(claim, now)) return fail("INVALID_OR_EXPIRED_CLAIM", 400);

    const variants = [
      claim.deviceMac,
      claim.deviceMac.replace(/:/g, "-"),
      claim.deviceMac.toLowerCase(),
      claim.deviceMac.toLowerCase().replace(/:/g, "-"),
    ];
    const session = await db.radiusSession.findFirst({
      where: {
        serviceId: claim.serviceId,
        nasDeviceId: claim.nasDeviceId,
        status: "ACTIVE",
        lastUpdateAt: { gte: new Date(now.getTime() - 10 * 60_000) },
        callingStationId: { in: variants },
      },
      orderBy: { lastUpdateAt: "desc" },
    });
    if (!session) {
      await db.hotspotDeviceRebindClaim.updateMany({
        where: { id: claim.id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
        data: { attempts: { increment: 1 } },
      });
      return fail("CONNECT_TO_MY_WORLDCONNECT_AND_RETRY", 409);
    }

    const sub = await db.subscription.findUnique({
      where: { id: claim.subscriptionId },
      select: {
        reference: true, status: true, source: true, voucherId: true, expiryTime: true,
        account: { select: { status: true, customer: { select: { status: true } } } },
        service: { select: {
          id: true, type: true, status: true, networkIdentity: true, nasDeviceId: true,
          nasDevice: { select: { code: true, status: true } },
        } },
      },
    });
    if (!sub || sub.source !== "VOUCHER" || !sub.voucherId || sub.status !== "ACTIVE" ||
        (sub.expiryTime && sub.expiryTime <= now) || sub.account.status !== "ACTIVE" ||
        sub.account.customer.status !== "ACTIVE" || sub.service.type !== "HOTSPOT" ||
        sub.service.status !== "ACTIVE" || sub.service.id !== claim.serviceId ||
        sub.service.nasDeviceId !== claim.nasDeviceId || sub.service.networkIdentity !== claim.deviceMac ||
        !sub.service.nasDevice || sub.service.nasDevice.status !== "ONLINE") {
      return fail("SUBSCRIPTION_NOT_ELIGIBLE", 409);
    }

    const consumedAt = new Date();
    const consumed = await db.$transaction(async (tx) => {
      const result = await tx.hotspotDeviceRebindClaim.updateMany({
        where: { id: claim.id, consumedAt: null, expiresAt: { gt: consumedAt }, attempts: { lt: 5 } },
        data: { consumedAt },
      });
      if (result.count === 1) {
        await tx.auditLog.create({
          data: {
            actorType: "CUSTOMER", actorId: null, actorName: "hotspot-device-rebind",
            action: "HOTSPOT_DEVICE_REBIND_CLAIM_CONSUMED",
            entityType: "HotspotDeviceRebindClaim", entityId: claim.id,
            afterJson: JSON.stringify({
              subscriptionReference: sub.reference,
              serviceId: claim.serviceId,
              nasDeviceId: claim.nasDeviceId,
              deviceMac: claim.deviceMac,
              evidenceReference: claim.evidenceReference,
            }),
            source: "customer_hotspot_device_rebind",
          },
        });
      }
      return result.count === 1;
    });
    if (!consumed) return fail("INVALID_OR_EXPIRED_CLAIM", 409);

    const credential = await ensureHotspotPortalCredential({
      subscriptionReference: sub.reference,
      deviceMac: claim.deviceMac,
      nasCode: sub.service.nasDevice.code,
    });
    if (!credential) return fail("CREDENTIAL_ISSUANCE_FAILED", 409);

    const jar = await cookies();
    jar.set(credential.cookieName, credential.cookieValue, {
      ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
      expires: credential.expiresAt,
    });
    return NextResponse.json({ ok: true, message: "Device recovery completed. Automatic reconnection is enabled." }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("[hotspot-device-rebind-claim] failed", error instanceof Error ? error.message.slice(0, 120) : "UNKNOWN");
    return fail("RECOVERY_UNAVAILABLE", 503);
  }
}
