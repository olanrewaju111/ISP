// GET/PATCH /api/customers/duplicates — FR-CUS-008 resolution flow (customers.write).
// OPEN rows can be CONFIRMED_DUPLICATE (the duplicate record is suspended) or
// DISMISSED (the pair is a legitimate coincidence), both audited (BR-040).
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "customers.read");
    const url = new URL(req.url);
    const status = url.searchParams.get("status");
    const rows = await db.customerDuplicate.findMany({
      where: status ? { status } : undefined,
      orderBy: { detectedAt: "desc" },
      take: 100,
      include: {
        primary: { select: { code: true, name: true, phone: true, email: true, status: true } },
        duplicate: { select: { code: true, name: true, phone: true, email: true, status: true, account: { select: { accountNumber: true } } } },
      },
    });
    return ok({
      open: await db.customerDuplicate.count({ where: { status: "OPEN" } }),
      duplicates: rows.map((d) => ({
        id: d.id, matchRule: d.matchRule, status: d.status, detectedAt: d.detectedAt, resolvedAt: d.resolvedAt,
        primary: d.primary, duplicate: d.duplicate,
      })),
    });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "customers.write");
    const body = await req.json();
    const row = await db.customerDuplicate.findUnique({ where: { id: String(body.duplicateId ?? "") } });
    if (!row) throw new ApiError("NOT_FOUND", "Duplicate record not found", 404);
    if (row.status !== "OPEN") throw new ApiError("ALREADY_RESOLVED", `Duplicate already resolved as ${row.status}`);
    const resolution = String(body.resolution ?? "");
    if (!["CONFIRMED_DUPLICATE", "DISMISSED"].includes(resolution)) {
      throw new ApiError("VALIDATION", "resolution must be CONFIRMED_DUPLICATE or DISMISSED");
    }

    await db.customerDuplicate.update({
      where: { id: row.id },
      data: { status: resolution, resolvedAt: new Date() },
    });

    if (resolution === "CONFIRMED_DUPLICATE") {
      // Suspend the duplicate customer so the twin identity cannot transact (FR-CUS-008)
      await db.customer.update({ where: { id: row.duplicateId }, data: { status: "SUSPENDED", notes: `Confirmed duplicate of ${row.primaryId} by ${user.name} on ${new Date().toISOString().slice(0, 10)}` } });
    }

    await audit({
      actor: user, action: "DUPLICATE_RESOLVE", entityType: "CustomerDuplicate", entityId: row.id,
      before: { status: row.status },
      after: { resolution, primary: row.primaryId, duplicate: row.duplicateId, suspended: resolution === "CONFIRMED_DUPLICATE" },
    });
    return ok({ id: row.id, status: resolution });
  });
}
