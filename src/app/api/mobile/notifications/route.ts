// GET /api/mobile/notifications — in-app notifications (UI-UX §6.2/6.4)
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    // Sweep round 3: `unread` was computed from the capped 50-row page, so it
    // silently read 3 once the 4th unread item existed past the page. The count
    // is a separate aggregate over the WHOLE set now. A bogus ?since= also
    // produced an Invalid Date -> Prisma 500; it is validated first.
    const sinceRaw = req.nextUrl.searchParams.get("since");
    let since: Date | null = null;
    if (sinceRaw) {
      since = new Date(sinceRaw);
      if (Number.isNaN(since.getTime())) throw new ApiError("VALIDATION", "since must be a valid ISO date");
    }
    const [notifications, unread] = await Promise.all([
      db.notification.findMany({
        where: {
          customerAccountId: ctx.account.id,
          ...(since ? { createdAt: { gte: since } } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      db.notification.count({ where: { customerAccountId: ctx.account.id, readAt: null } }),
    ]);
    return ok({
      unread,
      notifications: notifications.map((n) => ({
        id: n.id, title: n.title, body: n.body, template: n.template,
        status: n.status, createdAt: n.createdAt.toISOString(), readAt: n.readAt?.toISOString() ?? null,
        relatedType: n.relatedType, relatedId: n.relatedId,
      })),
    });
  });
}

// POST marks notifications read (idempotent)
export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const body = await req.json().catch(() => ({ })) as { ids?: string[] };
    if (Array.isArray(body.ids) && body.ids.length) {
      // Cap + type-filter: a multi-megabyte ids array previously produced a giant
      // SQL IN clause and non-string elements caused unhandled 500s (adversarial
      // sweep). Ownership scoping (customerAccountId) was already correct.
      const ids = body.ids.filter((v): v is string => typeof v === "string").slice(0, 200);
      if (ids.length) {
        await db.notification.updateMany({
          where: { id: { in: ids }, customerAccountId: ctx.account.id },
          data: { readAt: new Date(), status: "READ" },
        });
      }
    } else {
      await db.notification.updateMany({
        where: { customerAccountId: ctx.account.id, readAt: null },
        data: { readAt: new Date(), status: "READ" },
      });
    }
    return ok({ markedRead: true });
  });
}
