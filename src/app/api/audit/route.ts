// GET /api/audit — §12 audit trail query
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, listPage } from "@/lib/api";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "audit.view");
    const url = new URL(req.url);
    const q = url.searchParams.get("q")?.trim();
    const entity = url.searchParams.get("entity");
    const { page, skip, take } = listPage(url.searchParams.get("page"), null, 30, 30);
    const where: Record<string, unknown> = {};
    if (entity && entity !== "ALL") where.entityType = entity;
    if (q) {
      where.OR = [
        { actorName: { contains: q } },
        { action: { contains: q } },
        { entityId: { contains: q } },
      ];
    }
    const [total, logs, entities] = await Promise.all([
      db.auditLog.count({ where }),
      db.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
      db.auditLog.groupBy({ by: ["entityType"], _count: true }),
    ]);
    return ok({
      total, page,
      entities: entities.map((e) => ({ type: e.entityType, count: e._count })),
      logs: logs.map((l) => ({
        id: l.id, actorType: l.actorType, actorName: l.actorName, action: l.action,
        entityType: l.entityType, entityId: l.entityId,
        before: l.beforeJson ? JSON.parse(l.beforeJson) : null,
        after: l.afterJson ? JSON.parse(l.afterJson) : null,
        source: l.source, correlationId: l.correlationId, createdAt: l.createdAt,
      })),
    });
  });
}
