// GET/POST /api/mobile/support — Support (UI-UX §6.14): create a ticket, select
// category, describe the issue, view ticket status.
// Adversarial hardening (portal detail sweep):
//  - create + reply are state-changing and previously unthrottled — every other
//    money/auth-adjacent mobile POST is rate-limited, so a stolen cookie could
//    flood tickets (each create also allocates a unique reference). Bounded now.
//  - subject/description/body were only falsy-checked: " " passed and was stored
//    verbatim; whitespace-only input is now rejected and everything is trimmed
//    before the length caps.
//  - the reference sequence used count()+1, the same collision bug class already
//    fixed for customer codes in registerCustomerIdentity: once a ticket is ever
//    deleted the count drops below the highest issued suffix and new creates
//    collide on TKT-#### (unhandled P2002 -> 500). Sequence now derives from the
//    highest issued NUMERIC suffix and retries through P2002 races.
//  - the list was an unbounded findMany; it now serves the newest 100 with an
//    explicit `truncated` flag so a caller can disclose the cap instead of
//    silently pretending the list is complete.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { enforceRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { maxNumericSuffix } from "@/lib/sequence";

const CATEGORIES = ["CONNECTIVITY", "BILLING", "ACCOUNT", "INSTALLATION", "COMPLAINT", "OTHER"];

const TICKET_LIST_CAP = 100;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    // take one past the cap so cap detection is a length comparison, not a guess
    const rows = await db.supportTicket.findMany({
      where: { customerAccountId: ctx.account.id },
      orderBy: { createdAt: "desc" },
      take: TICKET_LIST_CAP + 1,
      // the field is named lastMessage — it must BE the latest message, so
      // desc + take 1 (asc + take 1 used to return the opening description).
      include: { messages: { where: { internal: false }, orderBy: { createdAt: "desc" }, take: 1 } },
    });
    const tickets = rows.slice(0, TICKET_LIST_CAP);
    return ok({
      tickets: tickets.map((t) => ({
        id: t.id, reference: t.reference, subject: t.subject, category: t.category,
        status: t.status, priority: t.priority, createdAt: t.createdAt.toISOString(),
        resolvedAt: t.resolvedAt?.toISOString() ?? null,
        lastMessage: t.messages[0]?.body ?? null,
      })),
      truncated: rows.length > TICKET_LIST_CAP,
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    // 5 new tickets / 10 min per account — a genuine outage report volume fits,
    // a scripted flood does not. Keyed by the server-resolved account id only:
    // x-forwarded-for is client-controlled before the edge proxy, so an IP-keyed
    // bucket would be defeated by rotating the header.
    await enforceRateLimit(`support-create:${ctx.account.id}`, 5, 10 * 60_000);
    const body = await req.json();
    const subject = String(body.subject ?? "").trim();
    const description = String(body.description ?? "").trim();
    if (!subject || !description) throw new ApiError("VALIDATION", "subject and description are required");
    const category = CATEGORIES.includes(String(body.category)) ? String(body.category) : "OTHER";
    const priority = ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(String(body.priority)) ? String(body.priority) : "MEDIUM";

    // Sequence derivation (functional deepening, mirrors registerCustomerIdentity):
    // scan the most recent references for the highest NUMERIC suffix. "TKT-HOTSPOT"
    // style codes sort above digits and parseInt to NaN — skip them rather than
    // resetting the sequence to 1. Reference allocation retries through P2002.
    let ticket: { id: string; reference: string; status: string } | null = null;
    for (let attempt = 0; attempt < 5 && !ticket; attempt++) {
      // §43: prefix-scoped scan + maxNumericSuffix — the unfiltered take-12
      // string-desc window goes blind the same way the HFX-S-… outage did;
      // see src/lib/sequence.ts.
      const recent = await db.supportTicket.findMany({
        where: { reference: { startsWith: "TKT-" } },
        select: { reference: true },
      });
      const lastSeq = maxNumericSuffix(recent, "TKT-");
      try {
        ticket = await db.supportTicket.create({
          data: {
            reference: `TKT-${String(lastSeq + 1 + attempt).padStart(4, "0")}`,
            customerAccountId: ctx.account.id,
            subject: subject.slice(0, 140),
            category,
            priority,
          },
          select: { id: true, reference: true, status: true },
        });
      } catch (err) {
        if ((err as { code?: string }).code === "P2002") continue; // concurrent create took the suffix — retry
        throw err;
      }
    }
    if (!ticket) throw new ApiError("VALIDATION", "Could not allocate a ticket reference, please retry", 503);

    await db.ticketMessage.create({
      data: { ticketId: ticket.id, authorType: "CUSTOMER", authorName: ctx.account.customer.name, body: description.slice(0, 4000) },
    });
    return ok({ ticket: { id: ticket.id, reference: ticket.reference, status: ticket.status } }, 201);
  });
}
