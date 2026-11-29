// GET/POST /api/support — FR-SUP-001..007
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError, num } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "support.read");
    const url = new URL(req.url);
    const status = url.searchParams.get("status");
    const priority = url.searchParams.get("priority");
    const where: Record<string, unknown> = {};
    if (status && status !== "ALL") where.status = status;
    if (priority && priority !== "ALL") where.priority = priority;
    const [total, tickets] = await Promise.all([
      db.supportTicket.count({ where }),
      db.supportTicket.findMany({
        where,
        include: {
          account: { include: { customer: { select: { name: true, code: true } } } },
          assignedTo: { select: { name: true } },
          _count: { select: { messages: true } },
        },
        orderBy: [{ priority: "asc" }, { createdAt: "desc" }],
        take: 200, // sweep round 3: bounded queue; `total` above stays the true size
      }),
    ]);
    const staff = await db.user.findMany({
      where: { roleCode: { in: ["SUPPORT_AGENT", "SUPPORT_MANAGER", "ISP_ADMIN"] }, status: "ACTIVE" },
      select: { id: true, name: true, roleCode: true },
    });
    const order = { URGENT: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    return ok({
      total,
      staff,
      tickets: tickets
        .sort((a, b) => (order[a.priority as keyof typeof order] ?? 9) - (order[b.priority as keyof typeof order] ?? 9))
        .map((t) => ({
          id: t.id, reference: t.reference, subject: t.subject, category: t.category,
          priority: t.priority, status: t.status, customer: t.account?.customer.name,
          assignedTo: t.assignedTo?.name, messages: t._count.messages,
          createdAt: t.createdAt, slaDueAt: t.slaDueAt, resolvedAt: t.resolvedAt,
        })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "support.write");
    const body = await req.json();
    if (!body.subject) throw new ApiError("VALIDATION", "subject is required");
    const seq = await db.supportTicket.count() + 1;
    // Sweep round 3: reference allocation stays collision-recovering like every
    // other rail — the count()+1 above is retained for the readable prefix, but
    // the create retries through P2002 instead of 500ing the clerk.
    const slaHours = { URGENT: 4, HIGH: 8, MEDIUM: 24, LOW: 48 } as Record<string, number>;
    const priority = String(body.priority ?? "MEDIUM");
    if (!(priority in slaHours)) throw new ApiError("VALIDATION", "priority must be one of URGENT, HIGH, MEDIUM, LOW");
    if (body.accountId) {
      const account = await db.customerAccount.findUnique({ where: { id: String(body.accountId) } });
      if (!account) throw new ApiError("VALIDATION", "accountId does not match a customer account");
    }
    // Message authorship integrity (adversarial sweep): staff could previously log
    // a message as authorType CUSTOMER with an arbitrary authorName — fabricating
    // customer statements in the thread. Staff-created messages are always logged
    // as STAFF under the session actor's name; any externally-logged statement is
    // recorded in the audit trail with the real logger.
    const authorType = "STAFF";
    const authorName = user.name;
    // Reference allocation is collision-recovering (sweep round 3): two clerks
    // creating tickets concurrently raced count()+1 onto the unique reference.
    let ticket: Awaited<ReturnType<typeof db.supportTicket.create>> | null = null;
    for (let attempt = 0; attempt < 5 && !ticket; attempt++) {
      try {
        ticket = await db.supportTicket.create({
          data: {
            reference: `TKT-${String(seq + attempt).padStart(4, "0")}`,
            customerAccountId: body.accountId ?? null,
            subject: String(body.subject),
            category: body.category ?? "OTHER",
            priority,
            status: "OPEN",
            slaDueAt: new Date(Date.now() + (slaHours[priority] ?? 24) * 36e5),
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== "P2002") throw err;
      }
    }
    if (!ticket) throw new ApiError("VALIDATION", "Could not allocate a ticket reference — try again", 503);
    await db.ticketMessage.create({
      data: { ticketId: ticket.id, authorType, authorName, body: String(body.body ?? body.subject) },
    });
    await audit({ actor: user, action: "TICKET_CREATE", entityType: "SupportTicket", entityId: ticket.id, after: { reference: ticket.reference, priority } });
    return ok({ ticket: { id: ticket.id, reference: ticket.reference } }, 201);
  });
}
