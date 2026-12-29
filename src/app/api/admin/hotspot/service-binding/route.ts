import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser, SESSION_COOKIE } from "@/lib/auth";
import { assertRolePermission } from "@/lib/role-authorization";
import { auditInTx, newCorrelationId } from "@/lib/audit";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { macIdentityVariants, normalizeMac } from "@/lib/hotspot";

export const dynamic = "force-dynamic";
const fail = (error: string, status: number) => NextResponse.json(
  { ok: false, error }, { status, headers: { "Cache-Control": "no-store" } },
);

export async function POST(req: NextRequest) {
  const jar = await cookies();
  const actor = await getSessionUser(jar.get(SESSION_COOKIE)?.value);
  if (!actor) return fail("UNAUTHENTICATED", 401);
  try { await assertRolePermission(actor.role, "hotspot.service_bind"); } catch { return fail("FORBIDDEN", 403); }
  const origin = req.headers.get("origin");
  if ((origin && origin !== req.nextUrl.origin) || req.headers.get("sec-fetch-site") === "cross-site") return fail("FORBIDDEN", 403);
  try { await enforceRateLimitStrict(`hotspot-service-bind:${actor.userId}:${clientIp(req)}`, 5, 60 * 60_000); }
  catch (error) {
    const code = (error as { code?: string })?.code;
    return fail(code === "RATE_LIMIT_UNAVAILABLE" ? "RATE_LIMIT_UNAVAILABLE" : "RATE_LIMITED", code === "RATE_LIMIT_UNAVAILABLE" ? 503 : 429);
  }

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  const reference = typeof body?.subscriptionReference === "string" ? body.subscriptionReference.trim().toUpperCase() : "";
  const nasCode = typeof body?.nasCode === "string" ? body.nasCode.trim().toUpperCase() : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  const evidenceReference = typeof body?.evidenceReference === "string" ? body.evidenceReference.trim().toUpperCase() : "";
  if (!/^HFX-SUB-[A-Z0-9-]{1,40}$/.test(reference) || !/^[A-Z0-9._-]{2,60}$/.test(nasCode) ||
      reason.length < 12 || reason.length > 500 || !/^TKT-[A-Z0-9-]{1,28}$/.test(evidenceReference)) return fail("VALIDATION", 400);

  const evidence = await db.supportTicket.findUnique({ where: { reference: evidenceReference }, select: { id: true } });
  if (!evidence) return fail("EVIDENCE_NOT_FOUND", 422);
  const nas = await db.nASDevice.findFirst({
    where: { code: nasCode }, select: { id: true, code: true, vendor: true, status: true, ipAddress: true, hotspotAddress: true },
  });
  if (!nas || nas.status !== "ONLINE" || nas.vendor !== "MIKROTIK" || !nas.hotspotAddress) return fail("NAS_NOT_ELIGIBLE", 422);

  const sub = await db.subscription.findUnique({
    where: { reference },
    include: { service: true, account: { include: { customer: true } }, voucher: { select: { id: true, status: true } } },
  });
  const now = new Date();
  if (!sub || sub.service.customerAccountId !== sub.customerAccountId || sub.status !== "ACTIVE" || (!sub.expiryTime || sub.expiryTime <= now) || sub.source !== "VOUCHER" ||
      !sub.voucherId || sub.voucher?.status !== "REDEEMED" || sub.account.status !== "ACTIVE" ||
      sub.account.customer.status !== "ACTIVE" || sub.service.type !== "HOTSPOT" || sub.service.status !== "ACTIVE") {
    return fail("SUBSCRIPTION_NOT_ELIGIBLE", 409);
  }
  if (!normalizeMac(sub.service.networkIdentity)) return fail("SERVICE_IDENTITY_NOT_MAC", 409);
  if (sub.service.nasDeviceId && sub.service.nasDeviceId !== nas.id) return fail("SERVICE_ALREADY_BOUND", 409);
  if (sub.service.nasDeviceId === nas.id) return NextResponse.json({ ok: true, alreadyBound: true, serviceId: sub.serviceId, nasCode: nas.code }, { headers: { "Cache-Control": "no-store" } });

  const correlationId = newCorrelationId("nasbind");
  try {
    await db.$transaction(async (tx) => {
      const [fresh, freshNas] = await Promise.all([
        tx.subscription.findUnique({
          where: { id: sub.id },
          include: { service: true, account: { include: { customer: true } }, voucher: { select: { status: true } } },
        }),
        tx.nASDevice.findUnique({ where: { id: nas.id }, select: { id: true, code: true, vendor: true, status: true, hotspotAddress: true } }),
      ]);
      if (!fresh || !freshNas || freshNas.code !== nas.code || freshNas.status !== "ONLINE" ||
          freshNas.vendor !== "MIKROTIK" || !freshNas.hotspotAddress ||
          fresh.status !== "ACTIVE" || !fresh.expiryTime || fresh.expiryTime <= new Date() ||
          fresh.source !== "VOUCHER" || !fresh.voucherId || fresh.voucher?.status !== "REDEEMED" ||
          fresh.service.customerAccountId !== fresh.customerAccountId || fresh.account.status !== "ACTIVE" || fresh.account.customer.status !== "ACTIVE" ||
          fresh.service.type !== "HOTSPOT" || fresh.service.status !== "ACTIVE" ||
          !normalizeMac(fresh.service.networkIdentity) || fresh.service.nasDeviceId) throw new Error("STATE_CHANGED");

      const conflicts = await tx.service.findMany({
        where: { id: { not: fresh.serviceId }, type: "HOTSPOT", networkIdentity: { in: macIdentityVariants(fresh.service.networkIdentity) } },
        select: { id: true },
        take: 2,
      });
      if (conflicts.length > 0) throw new Error("IDENTITY_CONFLICT");

      const changed = await tx.service.updateMany({
        where: { id: fresh.serviceId, type: "HOTSPOT", status: "ACTIVE", nasDeviceId: null, customerAccountId: fresh.customerAccountId },
        data: { nasDeviceId: nas.id },
      });
      if (changed.count !== 1) throw new Error("STATE_CHANGED");

      await auditInTx(tx, {
        actor, action: "HOTSPOT_SERVICE_NAS_BOUND", entityType: "Service", entityId: fresh.serviceId,
        before: { nasDeviceId: null, networkIdentity: fresh.service.networkIdentity },
        after: { nasDeviceId: nas.id, nasCode: nas.code, subscriptionReference: fresh.reference,
          voucherStatus: fresh.voucher?.status, reason, evidenceReference, evidenceTicketId: evidence.id },
        source: "admin_hotspot_service_remediation", correlationId,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "IDENTITY_CONFLICT") return fail("IDENTITY_CONFLICT", 409);
    if (message === "STATE_CHANGED") return fail("STATE_CHANGED", 409);
    console.error("[hotspot-service-remediation] transaction failed", error instanceof Error ? error.name : "UNKNOWN");
    return fail("REMEDIATION_FAILED", 500);
  }
  return NextResponse.json({ ok: true, serviceId: sub.serviceId, subscriptionReference: reference, nasCode: nas.code,
    message: "Existing hotspot service safely bound. Voucher and subscription lifecycle were not changed." },
    { headers: { "Cache-Control": "no-store" } });
}
