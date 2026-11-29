// GET/PATCH /api/support/[id] — ticket thread + actions (reply, assign, escalate, resolve)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requirePermission(req, "support.read");
    const { id } = await ctx.params;
    const ticket = await db.supportTicket.findUnique({
      where: { id },
      include: {
        account: { include: { customer: true } },
        assignedTo: { select: { name: true, roleCode: true } },
        messages: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!ticket) throw new ApiError("NOT_FOUND", "Ticket not found", 404);
    return ok({ ticket });
  });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission(req, "support.write");
    const { id } = await ctx.params;
    const body = await req.json();
    const ticket = await db.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new ApiError("NOT_FOUND", "Ticket not found", 404);
    const action = String(body.action ?? "REPLY");

    if (action === "REPLY") {
      if (!body.body) throw new ApiError("VALIDATION", "Message body required");
      await db.ticketMessage.create({
        data: { ticketId: id, authorType: "STAFF", authorName: user.name, body: String(body.body).slice(0, 4000), internal: Boolean(body.internal) }, // FR-SUP-005 internal notes
      });
      if (ticket.status === "OPEN") await db.supportTicket.update({ where: { id }, data: { status: "IN_PROGRESS" } });
      await audit({ actor: user, action: "TICKET_REPLY", entityType: "SupportTicket", entityId: id, after: { internal: Boolean(body.internal), length: String(body.body).length } });
    } else if (action === "ASSIGN") {
      await requirePermission(req, "support.assign"); // FR-SUP-003
      if (!body.assignedToId) throw new ApiError("VALIDATION", "assignedToId required");
      const assignee = await db.user.findUnique({ where: { id: String(body.assignedToId) } });
      if (!assignee || assignee.status !== "ACTIVE") throw new ApiError("VALIDATION", "assignedToId does not match an active staff user");
      await db.supportTicket.update({ where: { id }, data: { assignedToId: assignee.id, status: ticket.status === "OPEN" ? "IN_PROGRESS" : ticket.status } });
      await db.ticketMessage.create({ data: { ticketId: id, authorType: "SYSTEM", authorName: "System", body: `Ticket assigned to ${assignee?.name ?? "staff"}` } });
      await audit({ actor: user, action: "TICKET_ASSIGN", entityType: "SupportTicket", entityId: id, after: { assignedTo: assignee?.name } });
    } else if (action === "ESCALATE") {
      await requirePermission(req, "support.assign"); // FR-SUP-006
      const escPriority = body.priority === undefined ? ticket.priority : String(body.priority);
      if (!["URGENT", "HIGH", "MEDIUM", "LOW"].includes(escPriority)) {
        throw new ApiError("VALIDATION", "priority must be one of URGENT, HIGH, MEDIUM, LOW");
      }
      await db.supportTicket.update({ where: { id }, data: { status: "ESCALATED", priority: escPriority } });
      await db.ticketMessage.create({ data: { ticketId: id, authorType: "SYSTEM", authorName: "System", body: `Ticket escalated by ${user.name}${body.note ? `: ${body.note}` : ""}` } });
      await audit({ actor: user, action: "TICKET_ESCALATE", entityType: "SupportTicket", entityId: id, after: { note: body.note } });
    } else if (action === "RESOLVE") {
      await db.supportTicket.update({ where: { id }, data: { status: "RESOLVED", resolvedAt: new Date() } });
      await db.ticketMessage.create({ data: { ticketId: id, authorType: "STAFF", authorName: user.name, body: body.body ?? "Issue resolved.", internal: false } });
      await audit({ actor: user, action: "TICKET_RESOLVE", entityType: "SupportTicket", entityId: id });
    } else if (action === "CLOSE") {
      await db.supportTicket.update({ where: { id }, data: { status: "CLOSED" } });
      // Audit gap (adversarial sweep): CLOSE and SET_PRIORITY mutated SLA-relevant
      // ticket state with NO audit row — covert tampering with the support trail.
      await audit({ actor: user, action: "TICKET_CLOSE", entityType: "SupportTicket", entityId: id, before: { status: ticket.status } });
    } else if (action === "SET_PRIORITY") {
      const priority = String(body.priority ?? "");
      if (!["URGENT", "HIGH", "MEDIUM", "LOW"].includes(priority)) {
        throw new ApiError("VALIDATION", "priority must be one of URGENT, HIGH, MEDIUM, LOW");
      }
      await db.supportTicket.update({ where: { id }, data: { priority } });
      await audit({ actor: user, action: "TICKET_SET_PRIORITY", entityType: "SupportTicket", entityId: id, before: { priority: ticket.priority }, after: { priority } });
    } else {
      throw new ApiError("VALIDATION", `Unknown action '${action}'`);
    }
    const updated = await db.supportTicket.findUnique({ where: { id }, include: { messages: { orderBy: { createdAt: "asc" } }, assignedTo: { select: { name: true } } } });
    return ok({ ticket: updated });
  });
}
