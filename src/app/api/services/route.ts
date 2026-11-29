// GET/POST /api/services — FR-SVC-001..008
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "customers.read");
    const url = new URL(req.url);
    const accountId = url.searchParams.get("accountId");
    const status = url.searchParams.get("status");
    const q = url.searchParams.get("q")?.trim();
    const where: Record<string, unknown> = {};
    if (accountId) where.customerAccountId = accountId;
    if (status && status !== "ALL") where.status = status;
    if (q) {
      where.OR = [
        { name: { contains: q } }, { code: { contains: q } },
        { networkIdentity: { contains: q } }, { locationText: { contains: q } },
        { account: { customer: { name: { contains: q } } } },
      ];
    }
    const services = await db.service.findMany({
      where,
      include: {
        account: { include: { customer: { select: { name: true, code: true, type: true } } } },
        nasDevice: { select: { code: true, site: true, vendor: true, status: true } },
        _count: { select: { subscriptions: true, radiusSessions: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return ok({
      services: services.map((s) => ({
        id: s.id, code: s.code, name: s.name, type: s.type, status: s.status,
        locationText: s.locationText, networkIdentity: s.networkIdentity,
        customer: s.account.customer.name, customerCode: s.account.customer.code,
        customerType: s.account.customer.type, accountId: s.customerAccountId,
        nas: s.nasDevice, subscriptions: s._count.subscriptions, activeSessions: s._count.radiusSessions,
        installedAt: s.installedAt,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "services.write");
    const body = await req.json();
    if (!body.accountId || !body.name) throw new ApiError("VALIDATION", "accountId and name are required");
    const acct = await db.customerAccount.findUnique({ where: { id: String(body.accountId) }, include: { customer: true } });
    if (!acct) throw new ApiError("NOT_FOUND", "Customer account not found", 404);
    if (!body.networkIdentity) throw new ApiError("VALIDATION", "Network identity (PPPoE username / MAC) is required");
    const dup = await db.service.findUnique({ where: { networkIdentity: String(body.networkIdentity) } });
    if (dup) throw new ApiError("IDENTITY_TAKEN", "Network identity already in use");
    const seq = await db.service.count() + 1;
    const service = await db.service.create({
      data: {
        code: `HFX-S-${String(seq).padStart(4, "0")}`,
        customerAccountId: acct.id,
        type: body.type ?? "PPPOE",
        name: String(body.name),
        locationText: body.locationText ?? acct.customer.address ?? "",
        nasDeviceId: body.nasDeviceId ?? null,
        networkIdentity: String(body.networkIdentity),
        status: body.status ?? "PENDING_INSTALL",
        installedAt: body.status === "ACTIVE" ? new Date() : null,
        notes: body.notes ?? null,
      },
    });
    await audit({ actor: user, action: "SERVICE_CREATE", entityType: "Service", entityId: service.id, after: { code: service.code, identity: service.networkIdentity } });
    return ok({ service: { id: service.id, code: service.code } }, 201);
  });
}
