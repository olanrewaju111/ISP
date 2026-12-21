import { createHmac, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser, SESSION_COOKIE } from "@/lib/auth";
import { assertPermission } from "@/lib/rbac";
import { auditInTx, newCorrelationId } from "@/lib/audit";

export const dynamic = "force-dynamic";
const macOf = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim().toUpperCase().replace(/-/g, ":");
  return /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(s) ? s : null;
};
const digest = (code: string) => {
  const pepper = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? "";
  if (pepper.length < 32) throw new Error("Recovery pepper unavailable");
  return createHmac("sha256", pepper).update("myworldconnect:device-rebind:v1:" + code).digest("hex");
};
const fail = (code: string, status: number) => NextResponse.json({ ok: false, error: code }, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: NextRequest) {
  const jar = await cookies();
  const actor = await getSessionUser(jar.get(SESSION_COOKIE)?.value);
  if (!actor) return fail("UNAUTHENTICATED", 401);
  try { assertPermission(actor.role, "hotspot.device_rebind"); } catch { return fail("FORBIDDEN", 403); }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return fail("BAD_REQUEST", 400); }
  const reference = typeof body.subscriptionReference === "string" ? body.subscriptionReference.trim() : "";
  const mac = macOf(body.deviceMac);
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
  const evidenceReference = typeof body.evidenceReference === "string" ? body.evidenceReference.trim().slice(0, 120) : "";
  if (!/^HFX-SUB-[A-Z0-9-]{3,32}$/.test(reference) || !mac || reason.length < 12 || evidenceReference.length < 4) return fail("VALIDATION", 400);

  const now = new Date(), observedSince = new Date(now.getTime() - 10 * 60_000);
  const sub = await db.subscription.findUnique({ where: { reference }, include: { account: { include: { customer: true } }, service: { include: { nasDevice: true } } } });
  if (!sub || sub.status !== "ACTIVE" || (sub.expiryTime && sub.expiryTime <= now) || sub.source !== "VOUCHER" || !sub.voucherId ||
      sub.account.status !== "ACTIVE" || sub.account.customer.status !== "ACTIVE" || sub.service.type !== "HOTSPOT" ||
      sub.service.status !== "ACTIVE" || !sub.service.nasDeviceId || !sub.service.nasDevice || sub.service.nasDevice.status !== "ONLINE") return fail("REBIND_NOT_ELIGIBLE", 409);
  const remaining = sub.dataAllowanceMb === null ? null : sub.dataAllowanceMb + sub.rolloverMb - sub.dataUsedMb - sub.rolloverUsedMb;
  if (remaining !== null && remaining <= 0) return fail("NO_REMAINING_DATA", 409);

  const observations = await db.radiusSession.findMany({
    where: { serviceId: sub.serviceId, nasDeviceId: sub.service.nasDeviceId, status: "ACTIVE", lastUpdateAt: { gte: observedSince }, callingStationId: { not: null } },
    orderBy: { lastUpdateAt: "desc" }, take: 40, select: { callingStationId: true },
  });
  if (!observations.some(x => macOf(x.callingStationId) === mac)) return fail("DEVICE_NOT_OBSERVED_ON_REGISTERED_NAS", 409);

  const claimCode = randomBytes(24).toString("base64url"), codeDigest = digest(claimCode);
  const expiresAt = new Date(now.getTime() + 10 * 60_000), correlationId = newCorrelationId("rebind");
  try {
    await db.$transaction(async tx => {
      const fresh = await tx.subscription.findUnique({ where: { id: sub.id }, include: { account: { include: { customer: true } }, service: { include: { nasDevice: true } } } });
      if (!fresh || fresh.status !== "ACTIVE" || (fresh.expiryTime && fresh.expiryTime <= new Date()) || fresh.source !== "VOUCHER" || !fresh.voucherId ||
          fresh.account.status !== "ACTIVE" || fresh.account.customer.status !== "ACTIVE" || fresh.service.type !== "HOTSPOT" ||
          fresh.service.status !== "ACTIVE" || fresh.service.nasDeviceId !== sub.service.nasDeviceId || fresh.service.nasDevice?.status !== "ONLINE") throw new Error("REBIND_STATE_CHANGED");
      const collision = await tx.service.findFirst({ where: { networkIdentity: mac, id: { not: fresh.serviceId } }, select: { id: true } });
      if (collision) throw new Error("DEVICE_IDENTITY_IN_USE");
      const recent = await tx.radiusSession.findMany({ where: { serviceId: fresh.serviceId, nasDeviceId: fresh.service.nasDeviceId, status: "ACTIVE", lastUpdateAt: { gte: observedSince }, callingStationId: { not: null } }, take: 40, select: { callingStationId: true } });
      if (!recent.some(x => macOf(x.callingStationId) === mac)) throw new Error("DEVICE_OBSERVATION_STALE");
      const oldSessions = await tx.radiusSession.findMany({
        where: { serviceId: fresh.serviceId, nasDeviceId: fresh.service.nasDeviceId, status: "ACTIVE", callingStationId: { not: null } },
        select: { sessionKey: true, username: true, acctSessionId: true, nasDeviceId: true, callingStationId: true },
      });
      for (const session of oldSessions) {
        if (macOf(session.callingStationId) === mac) continue;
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
      await tx.hotspotReconnectCredential.updateMany({ where: { subscriptionId: fresh.id, serviceId: fresh.serviceId, revokedAt: null }, data: { revokedAt: new Date(), revocationReason: "ADMIN_DEVICE_REBIND" } });
      await tx.hotspotDeviceRebindClaim.create({ data: { codeDigest, subscriptionId: fresh.id, serviceId: fresh.serviceId, deviceMac: mac, nasDeviceId: fresh.service.nasDeviceId!, createdBy: actor.userId, reason, evidenceReference, expiresAt } });
      await auditInTx(tx, { actor, action: "HOTSPOT_DEVICE_REBOUND", entityType: "Service", entityId: fresh.serviceId,
        before: { networkIdentity: fresh.service.networkIdentity },
        after: { networkIdentity: mac, subscriptionReference: fresh.reference, nasDeviceId: fresh.service.nasDeviceId, reason, evidenceReference, claimExpiresAt: expiresAt.toISOString() },
        source: "admin_hotspot_device_rebind", correlationId });
    });
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    if (m === "DEVICE_IDENTITY_IN_USE") return fail(m, 409);
    if (m === "DEVICE_OBSERVATION_STALE" || m === "REBIND_STATE_CHANGED") return fail("REBIND_STATE_CHANGED", 409);
    console.error("[hotspot-device-rebind] transaction failed", m.slice(0, 120));
    return fail("REBIND_FAILED", 500);
  }
  return NextResponse.json({ ok: true, claimCode, expiresAt: expiresAt.toISOString(), message: "Give this one-time code to the verified customer. It is displayed once and expires in 10 minutes." }, { headers: { "Cache-Control": "no-store" } });
}
