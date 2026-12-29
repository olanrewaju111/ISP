// GET /api/fup/policies — FUP policy catalogue only (no usage counters/events).
// Products-view needs the policy list to attach FUP to plans (FR-PRD-009);
// usage counters remain admin-only under /api/fup (fup.write).
import { NextRequest } from "next/server";
import { requireUser, handle, ok } from "@/lib/api";
import { hasRolePermission } from "@/lib/role-authorization";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    // Least privilege: anyone who can read products may read the FUP catalogue;
    // full FUP administration (counters, events) still requires fup.write.
    if (!(await hasRolePermission(user.role, "products.read")) && !(await hasRolePermission(user.role, "fup.write"))) {
      return ok({ policies: [] });
    }
    const policies = await db.fUPPolicy.findMany({
      orderBy: { createdAt: "asc" },
    });
    return ok({
      policies: policies.map((p) => ({
        id: p.id, code: p.code, name: p.name, measure: p.measure, period: p.period,
        thresholdGb: +(p.thresholdMb / 1024).toFixed(0), postSpeedKbps: p.postSpeedKbps,
        postAction: p.postAction, version: p.version, status: p.status,
      })),
    });
  });
}
