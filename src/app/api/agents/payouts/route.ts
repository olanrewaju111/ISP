// GET/POST/PATCH /api/agents/payouts — commission accrual settlement (report §4.4).
// Accruals are computed in the agents league report; payouts record what was
// actually released to the agent.
//
// Adversarial sweep (agent round):
//  - BR-016 own-records: an AGENT session could not see its own payout history
//    at all (the GET demanded agents.read, which AGENT lacks). Agents now get a
//    FORCED self-scoped read — the ?agentId= query parameter is ignored for
//    them — while staff keep the full agents.read view. Internal staff names
//    (recordedBy) are redacted to "myWorldConnect finance" on the agent path.
//  - The status summary was a GLOBAL groupBy even when ?agentId= filtered the
//    list, so a filtered view still leaked all-agent totals. Summary and list
//    now share one where-clause, and the 200-row window discloses truncation.
//  - POST accepted unbounded money-out amounts (funding has a ₦50M cap),
//    free-text periodKey, unbounded notes; the reference sequence was an
//    in-memory counter that raced to duplicate references (P2002 → 500) and
//    could produce "PAY-AG-NaN". Amounts go through the shared kobo guard,
//    periodKey is YYYY-MM, notes are bounded, and the reference is re-derived
//    from the database on collision (P2002 retry, §30 pattern).
//
// KPI-parity probe (§34 round 2): the probe WARNed that lifetime PAID
// commission exceeded the report's lifetime accrual — and the route had NO
// accrual ceiling, so money-out could drift above what the agent actually
// earned with nothing but the ₦50M single-entry cap. COMMISSION payouts are
// now ceilinged against the lifetime commission accrual (the same quantity
// the league report shows), already-released payouts included. The check runs
// before the create AND is re-asserted after it (a concurrent payout for the
// same agent that slipped past the pre-check auto-cancels the over-ceiling
// row instead of releasing the money). WHOLESALE_SETTLEMENT has no accrual
// identity to contradict, so the single-entry cap remains its only bound.
import { NextRequest } from "next/server";
import { requireUser, requirePermission, assertPermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { parsePeriodKey, payoutKoboFromNaira, payoutRefFromSeq, commissionAccrualKobo } from "@/lib/agent-params";
import { lagosMonthKey } from "@/lib/usage-monthly";
import { maxNumericSuffix } from "@/lib/sequence";

const PAYOUT_WINDOW = 200;
const REF_RETRIES = 3;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const url = new URL(req.url);
    // Scope FIRST (agents: forced self-view, no parameter influence), then the
    // staff permission check — an agent must never reach another agent's rows.
    const isAgent = user.role === "AGENT";
    const where: { agentId?: string } = {};
    if (isAgent) {
      await assertPermission(user.role, "agent.portal");
      if (!user.agentId) throw new ApiError("NO_AGENT", "Session is not linked to an agent", 403);
      where.agentId = user.agentId;
    } else {
      await requirePermission(req, "agents.read");
      const agentId = url.searchParams.get("agentId");
      if (agentId) where.agentId = agentId;
    }
    const [total, payouts, agg] = await Promise.all([
      db.agentPayout.count({ where }),
      db.agentPayout.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: PAYOUT_WINDOW,
        include: { agent: { select: { code: true, businessName: true } } },
      }),
      db.agentPayout.groupBy({ by: ["status"], _count: true, _sum: { amount: true }, where }),
    ]);
    return ok({
      summary: Object.fromEntries(agg.map((a) => [a.status, { count: a._count, naira: (a._sum.amount ?? 0) / 100 }])),
      // Same window as the list — the summary can no longer out-run the rows.
      truncated: total > payouts.length,
      total,
      payouts: payouts.map((p) => ({
        id: p.id, reference: p.reference, agent: `${p.agent.code} ${p.agent.businessName}`,
        agentId: p.agentId, amountNaira: p.amount / 100, kind: p.kind, periodKey: p.periodKey,
        status: p.status, note: p.note,
        recordedBy: isAgent ? "myWorldConnect finance" : p.recordedBy,
        paidAt: p.paidAt, createdAt: p.createdAt,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "agents.write");
    const body = await req.json();
    const agent = await db.agent.findUnique({ where: { id: String(body.agentId ?? "") } });
    if (!agent) throw new ApiError("NOT_FOUND", "Agent not found", 404);
    const amount = payoutKoboFromNaira(body.amountNaira);
    if (!amount.ok) throw new ApiError("VALIDATION", amount.reason);
    const period = parsePeriodKey(body.periodKey);
    if (!period.ok) throw new ApiError("VALIDATION", period.reason);
    const kind = String(body.kind ?? "COMMISSION");
    if (!["COMMISSION", "WHOLESALE_SETTLEMENT"].includes(kind)) throw new ApiError("VALIDATION", "kind must be COMMISSION or WHOLESALE_SETTLEMENT");
    const note = body.note ? String(body.note).slice(0, 200) : null;

    // --- Commission accrual ceiling (§34 parity fix) -------------------------
    // Lifetime accrual uses the SAME margin set the league/report/probe use:
    // every agent-owned voucher that has been sold (soldAt set), retail minus
    // the frozen wholesale cost, × the stored rate. Released = RECORDED + PAID
    // COMMISSION payouts already against it (CANCELLED rows release nothing).
    let accrual = 0;
    if (kind === "COMMISSION") {
      const [marginAgg, releasedAgg] = await Promise.all([
        db.voucher.aggregate({
          where: { ownerAgentId: agent.id, soldAt: { not: null } },
          _sum: { retailPrice: true, wholesaleCost: true },
        }),
        db.agentPayout.aggregate({
          where: { agentId: agent.id, kind: "COMMISSION", status: { in: ["RECORDED", "PAID"] } },
          _sum: { amount: true },
        }),
      ]);
      const marginKobo = (marginAgg._sum.retailPrice ?? 0) - (marginAgg._sum.wholesaleCost ?? 0);
      accrual = commissionAccrualKobo(marginKobo, agent.commissionRate);
      const released = releasedAgg._sum.amount ?? 0;
      const headroom = accrual - released;
      if (amount.value > headroom) {
        throw new ApiError("CEILING_EXCEEDED", `Commission payout exceeds the accrual ceiling — lifetime accrual ₦${(accrual / 100).toFixed(2)} at the agent's ${agent.commissionRate} rate, already released ₦${(released / 100).toFixed(2)}, headroom ₦${(Math.max(0, headroom) / 100).toFixed(2)} (§34 parity: payouts cannot exceed what the agent earned)`, 422);
      }
    }

    // Reference serial is re-derived from the database on every attempt: two
    // concurrent POSTs used to share the in-memory counter and one died on the
    // unique reference with a 500.
    let payout: { id: string; reference: string } | null = null;
    for (let attempt = 0; attempt < REF_RETRIES && !payout; attempt++) {
      // §43: prefix-scoped scan + maxNumericSuffix — a single non-numeric or
      // wider-digit PAY-AG- row topping the string-desc findFirst would reset
      // the serial through payoutRefSeq's 0 fallback; see src/lib/sequence.ts.
      const rows = await db.agentPayout.findMany({ where: { reference: { startsWith: "PAY-AG-" } }, select: { reference: true } });
      const reference = payoutRefFromSeq(maxNumericSuffix(rows, "PAY-AG-") + 1);
      try {
        payout = await db.agentPayout.create({
          data: {
            reference,
            agentId: agent.id, amount: amount.value, kind,
            // Lagos-anchored default — the payout periodKey is judged against the
            // Lagos month keys the reports use (§4.4), not the UTC month.
            periodKey: period.value ?? lagosMonthKey(new Date()),
            note,
            recordedBy: user.name,
            status: "RECORDED",
          },
          select: { id: true, reference: true },
        });
      } catch (err) {
        if ((err as { code?: string })?.code !== "P2002") throw err;
        // Another writer took the serial — re-read and retry.
      }
    }
    if (!payout) throw new ApiError("CONFLICT", "Payout reference could not be allocated after retries — try again", 409);

    // Post-create re-assertion: a payout for the SAME agent recorded
    // concurrently could have slipped past the pre-check before our row
    // landed. If the ceiling no longer holds, auto-cancel THIS row (guarded —
    // only while still RECORDED, never a row already marked PAID) so the
    // released total stays inside the accrual; the cancelled row stays in the
    // history with the reason, audited for the reconciliation trail.
    if (kind === "COMMISSION") {
      const stillOver = await db.agentPayout.aggregate({
        where: { agentId: agent.id, kind: "COMMISSION", status: { in: ["RECORDED", "PAID"] } },
        _sum: { amount: true },
      });
      if ((stillOver._sum.amount ?? 0) > accrual) {
        await db.agentPayout.updateMany({
          where: { id: payout.id, status: "RECORDED" },
          data: { status: "CANCELLED", note: "Auto-cancelled — exceeded the commission accrual ceiling (§34 parity)" },
        });
        await audit({ actor: user, action: "AGENT_PAYOUT_CEILING_CANCEL", entityType: "AgentPayout", entityId: payout.id, after: { reference: payout.reference, agent: agent.code, amountNaira: amount.value / 100, accrual, releasedAfter: stillOver._sum.amount ?? 0 } });
        throw new ApiError("CEILING_EXCEEDED", `Payout cancelled — a concurrent commission payout consumed the accrual headroom (ceiling ₦${(accrual / 100).toFixed(2)})`, 422);
      }
    }

    await audit({ actor: user, action: "AGENT_PAYOUT_RECORD", entityType: "AgentPayout", entityId: payout.id, after: { reference: payout.reference, agent: agent.code, amountNaira: amount.value / 100, kind } });
    return ok({ id: payout.id, reference: payout.reference }, 201);
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "agents.write");
    const body = await req.json();
    const payout = await db.agentPayout.findUnique({ where: { id: String(body.payoutId ?? "") } });
    if (!payout) throw new ApiError("NOT_FOUND", "Payout not found", 404);
    if (payout.status !== "RECORDED") throw new ApiError("INVALID_STATUS", `Payout is ${payout.status}`);
    const note = body.note ? String(body.note).slice(0, 200) : null;
    const action = String(body.action ?? "");
    if (action === "MARK_PAID") {
      await db.agentPayout.update({ where: { id: payout.id }, data: { status: "PAID", paidAt: new Date(), ...(note ? { note } : {}) } });
      await audit({ actor: user, action: "AGENT_PAYOUT_PAID", entityType: "AgentPayout", entityId: payout.id, after: { reference: payout.reference, ...(note ? { note } : {}) } });
      return ok({ id: payout.id, status: "PAID" });
    }
    if (action === "CANCEL") {
      await db.agentPayout.update({ where: { id: payout.id }, data: { status: "CANCELLED", ...(note ? { note } : {}) } });
      await audit({ actor: user, action: "AGENT_PAYOUT_CANCEL", entityType: "AgentPayout", entityId: payout.id, before: { status: "RECORDED" }, after: { status: "CANCELLED", ...(note ? { note } : {}) } });
      return ok({ id: payout.id, status: "CANCELLED" });
    }
    throw new ApiError("VALIDATION", "action must be MARK_PAID or CANCEL");
  });
}
