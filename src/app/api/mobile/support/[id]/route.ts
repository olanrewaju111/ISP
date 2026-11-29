// GET/POST /api/mobile/support/[id] — ticket conversation (UI-UX §6.14):
// view status, respond to support, review resolution. FR-CUS-010: only the
// owning customer can read or reply.
// Reply is rate-limited per account (the stolen-cookie flood vector on the
// conversation thread) and trims its body — " " previously passed the falsy
// check and was stored as a message.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { enforceRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    const { id } = await ctx.params;
    // Sweep round 3: a months-long thread used to load EVERY message on every
    // expand — the newest 200 are the conversation the customer needs; the flag
    // tells the UI older messages exist.
    const MSG_CAP = 200;
    const ticket = await db.supportTicket.findFirst({
      where: { id, customerAccountId: caller.account.id },
      include: { messages: { where: { internal: false }, orderBy: { createdAt: "asc" } } },
    });
    if (!ticket) throw new ApiError("NOT_FOUND", "Ticket not found", 404);
    // newest 200 = drop from the front of the asc-ordered array
    const messages = ticket.messages.length > MSG_CAP ? ticket.messages.slice(ticket.messages.length - MSG_CAP) : ticket.messages;
    return ok({
      ticket: {
        id: ticket.id, reference: ticket.reference, subject: ticket.subject, category: ticket.category,
        status: ticket.status, priority: ticket.priority, createdAt: ticket.createdAt.toISOString(),
        resolvedAt: ticket.resolvedAt?.toISOString() ?? null,
      },
      messages: messages.map((m) => ({
        id: m.id, authorType: m.authorType, authorName: m.authorName, body: m.body, createdAt: m.createdAt.toISOString(),
      })),
      truncated: ticket.messages.length > MSG_CAP,
    });
  });
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    const { id } = await ctx.params;
    // Conversational volume, not a broadcast channel: 20 replies / 10 min per
    // account, keyed by the server-resolved account id (client headers are
    // attacker-controlled and would make an IP key meaningless).
    await enforceRateLimit(`support-reply:${caller.account.id}`, 20, 10 * 60_000);
    const body = await req.json();
    const text = String(body.body ?? "").trim();
    if (!text) throw new ApiError("VALIDATION", "body is required");
    const ticket = await db.supportTicket.findFirst({ where: { id, customerAccountId: caller.account.id } });
    if (!ticket) throw new ApiError("NOT_FOUND", "Ticket not found", 404);
    const message = await db.ticketMessage.create({
      data: { ticketId: ticket.id, authorType: "CUSTOMER", authorName: caller.account.customer.name, body: text.slice(0, 4000) },
    });
    return ok({ message: { id: message.id, createdAt: message.createdAt.toISOString() } }, 201);
  });
}
