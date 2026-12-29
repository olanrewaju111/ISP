import { createHmac, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser, SESSION_COOKIE } from "@/lib/auth";
import { assertRolePermission } from "@/lib/role-authorization";
import { auditInTx, newCorrelationId } from "@/lib/audit";
import { remainingMb } from "@/lib/rollover";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { normalizeRebindMac, parseRebindRequest, recentRebindObservationMatches, rebindMacCollisionExists, REBIND_CLAIM_TTL_MS } from "@/lib/hotspot-device-rebind";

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
  const jar = await cookies();
  const actor = await getSessionUser(jar.get(SESSION_COOKIE)?.value);
  if (!actor) return fail("UNAUTHENTICATED", 401);
  try { await assertRolePermission(actor.role, "hotspot.device_rebind"); } catch { return fail("FORBIDDEN", 403); }

  const origin = req.headers.get("origin");
  if ((origin && origin !== req.nextUrl.origin) || req.headers.get("sec-fetch-site") === "cross-site") {
    return fail("FORBIDDEN", 403);
  }
  try {
    await enforceRateLimitStrict(`hotspot-device-rebind:${actor.userId}:${clientIp(req)}`, 5, 60 * 60_000);
  } catch {
    return fail("RATE_LIMITED", 429);
  }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return fail("BAD_REQUEST", 400); }
  const parsed = parseRebindRequest(body);
  if (!parsed) return fail("VALIDATION", 400);
  const { subscriptionReference: reference, deviceMac: mac, reason, evidenceReference } = parsed;

  const evidence = await db.supportTicket.findUnique({
    where: { reference: evidenceReference },
    select: { id: true, status: true },
  });
  if (!evidence) return fail("EVIDENCE_NOT_FOUND", 422);

  const now = new Date();
  const observedSince = new Date(now.getTime() - 10 * 60_000);
  const sub = await db.subscription.findUnique({
    where: { reference },
    include: { account: { include: { customer: true } }, service: { include: { nasDevice: true } } },
  });
  if (!sub || sub.status !== "ACTIVE" || (sub.expiryTime && sub.expiryTime <= now) || sub.source !== "VOUCHER" || !sub.voucherId ||
      sub.account.status !== "ACTIVE" || sub.account.customer.status !== "ACTIVE" || sub.service.type !== "HOTSPOT" ||
      sub.service.status !== "ACTIVE" || !sub.service.nasDeviceId || !sub.service.nasDevice || sub.service.nasDevice.status !== "ONLINE") {
    return fail("REBIND_NOT_ELIGIBLE", 409);
  }
  const nasDeviceId = sub.service.nasDeviceId;
  if (sub.dataAllowanceMb !== null && remainingMb(sub, now) <= 0) return fail("NO_REMAINING_DATA", 409);

  const observations = await db.radiusSession.findMany({
    where: { serviceId: sub.serviceId, nasDeviceId, status: "ACTIVE", lastUpdateAt: { gte: observedSince } },
    orderBy: { lastUpdateAt: "desc" }, take: 40,
    select: { callingStationId: true, lastUpdateAt: true },
  });
  if (!recentRebindObservationMatches(observations, mac, now)) {
    return fail("DEVICE_NOT_OBSERVED_ON_REGISTERED_NAS", 409);
  }

  const claimCode = randomBytes(24).toString("base64url");
  const codeDigest = digest(claimCode);
  const expiresAt = new Date(now.getTime() + REBIND_CLAIM_TTL_MS);
  const correlationId = newCorrelationId("rebind");

  try {
    await db.$transaction(async (tx) => {
      const fresh = await tx.subscription.findUnique({
        where: { id: sub.id },
        include: { account: { include: { customer: true } }, service: { include: { nasDevice: true } } },
      });
      if (!fresh || fresh.status !== "ACTIVE" || (fresh.expiryTime && fresh.expiryTime <= new Date()) || fresh.source !== "VOUCHER" || !fresh.voucherId ||
          fresh.account.status !== "ACTIVE" || fresh.account.customer.status !== "ACTIVE" || fresh.service.type !== "HOTSPOT" ||
          fresh.service.status !== "ACTIVE" || fresh.service.nasDeviceId !== nasDeviceId || fresh.service.nasDevice?.status !== "ONLINE") {
        throw new Error("REBIND_STATE_CHANGED");
      }

      const possibleCollisions = await tx.service.findMany({
        where: { type: "HOTSPOT", networkIdentity: { in: [mac, mac.replace(/:/g, "-"), mac.toLowerCase(), mac.toLowerCase().replace(/:/g, "-")] } },
        select: { id: true, networkIdentity: true },
      });
      if (rebindMacCollisionExists(mac, fresh.serviceId, possibleCollisions)) throw new Error("DEVICE_IDENTITY_IN_USE");

      const recent = await tx.radiusSession.findMany({
        where: { serviceId: fresh.serviceId, nasDeviceId, status: "ACTIVE", lastUpdateAt: { gte: observedSince } },
        take: 40, select: { callingStationId: true, lastUpdateAt: true },
      });
      if (!recentRebindObservationMatches(recent, mac, new Date())) throw new Error("DEVICE_OBSERVATION_STALE");

      const oldSessions = await tx.radiusSession.findMany({
        where: { serviceId: fresh.serviceId, nasDeviceId, status: "ACTIVE" },
        select: { sessionKey: true, username: true, acctSessionId: true, nasDeviceId: true, callingStationId: true },
      });
      for (const session of oldSessions) {
        if (normalizeRebindMac(session.callingStationId) === mac) continue;
        await tx.hotspotDisconnectJob.upsert({
          where: { idempotencyKey: `DEVICE-REBIND:${fresh.serviceId}:${session.sessionKey}`.slice(0, 180) },
          create: {
            idempotencyKey: `DEVICE-REBIND:${fresh.serviceId}:${session.sessionKey}`.slice(0, 180),
            subscriptionId: fresh.id, nasDeviceId: session.nasDeviceId, username: session.username,
            acctSessionId: session.acctSessionId, deviceMac: session.callingStationId,
            sourceReference: `DEVICE-REBIND:${reference}`,
          },
          update: {},
        });
      }

      await tx.service.update({ where: { id: fresh.serviceId }, data: { networkIdentity: mac } });
      await tx.hotspotReconnectCredential.updateMany({
        where: { subscriptionId: fresh.id, serviceId: fresh.serviceId, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: "ADMIN_DEVICE_REBIND" },
      });
      await tx.hotspotDeviceRebindClaim.create({
        data: { codeDigest, subscriptionId: fresh.id, serviceId: fresh.serviceId, deviceMac: mac,
          nasDeviceId, createdBy: actor.userId, reason, evidenceReference, expiresAt },
      });
      await auditInTx(tx, {
        actor, action: "HOTSPOT_DEVICE_REBOUND", entityType: "Service", entityId: fresh.serviceId,
        before: { networkIdentity: fresh.service.networkIdentity },
        after: { networkIdentity: mac, subscriptionReference: fresh.reference, nasDeviceId, reason,
          evidenceReference, evidenceTicketId: evidence.id, claimExpiresAt: expiresAt.toISOString() },
        source: "admin_hotspot_device_rebind", correlationId,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "DEVICE_IDENTITY_IN_USE") return fail("DEVICE_IDENTITY_IN_USE", 409);
    if (message === "DEVICE_OBSERVATION_STALE" || message === "REBIND_STATE_CHANGED") return fail("REBIND_STATE_CHANGED", 409);
    console.error("[hotspot-device-rebind] transaction failed", error instanceof Error ? error.name : "UNKNOWN");
    return fail("REBIND_FAILED", 500);
  }

  return NextResponse.json({
    ok: true,
    claimCode,
    expiresAt: expiresAt.toISOString(),
    message: "Give this one-time code to the verified customer. It is displayed once and expires in 10 minutes.",
  }, { headers: { "Cache-Control": "no-store" } });
}
