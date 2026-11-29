// GET/PATCH /api/notifications — FR-NTF-001..007
import { NextRequest } from "next/server";
import { requireUser, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const url = new URL(req.url);
    const since = url.searchParams.get("since");
    const where: Record<string, unknown> = { audienceType: "STAFF", userId: user.userId };
    if (since) where.createdAt = { gte: new Date(since) };
    const [notifications, unread] = await Promise.all([
      db.notification.findMany({ where, orderBy: { createdAt: "desc" }, take: 30 }),
      db.notification.count({ where: { ...where, status: "SENT" } }),
    ]);
    return ok({ unread, notifications });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const body = await req.json();
    if (body.markAllRead) {
      await db.notification.updateMany({ where: { audienceType: "STAFF", userId: user.userId, status: "SENT" }, data: { status: "READ", readAt: new Date() } });
    } else if (body.id) {
      await db.notification.updateMany({ where: { id: String(body.id), userId: user.userId }, data: { status: "READ", readAt: new Date() } });
    }
    return ok({ done: true });
  });
}
