// GET /api/mobile/services/[id] — service detail (UI-UX §6.5): subscription, usage,
// sessions where available, FUP status, per-day usage chart data, payment history,
// support entry point. Optional ?months=N (1..24) adds a per-month rollup — the
// param gates the extra projection, so the default GET's cost and shape are
// unchanged for existing consumers.
// FR-CUS-010: 404 for any service not owned by the authenticated customer.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { buildServiceSummary } from "@/lib/customer-view";
import { buildServiceDailyUsage } from "@/lib/usage-daily";
import { buildServiceMonthlyUsage, parseMonthsParam } from "@/lib/usage-monthly";
import { maskVoucherCode } from "@/lib/format";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    // ?months validated before anything else: a bogus param is a caller bug,
    // and 400-with-reason beats silently charting a different window.
    const months = parseMonthsParam(req.nextUrl.searchParams.get("months"));
    if (!months.ok) throw new ApiError("INVALID_PARAM", months.reason, 400);
    const { id } = await ctx.params;
    const owned = await db.service.findFirst({ where: { id, customerAccountId: caller.account.id } });
    if (!owned) throw new ApiError("NOT_FOUND", "Service not found", 404);

    const summary = await buildServiceSummary(id);
    const [sessions, payments, dailyUsage, monthlyUsage, voucherHistory] = await Promise.all([
      db.radiusSession.findMany({
        where: { serviceId: id },
        orderBy: { startedAt: "desc" },
        take: 10,
        select: { sessionKey: false, username: true, framedIp: true, status: true, startedAt: true, lastUpdateAt: true, stoppedAt: true, sessionTimeSec: true, inputOctetsMb: true, outputOctetsMb: true },
      }),
      db.payment.findMany({
        where: { customerAccountId: caller.account.id },
        orderBy: { createdAt: "desc" },
        take: 15,
        select: { reference: true, amount: true, provider: true, status: true, purpose: true, initiatedAt: true, confirmedAt: true },
      }),
      // §27 follow-up: 14-day per-day rollup from the accounting rail (deltas of
      // cumulative counters — same convention as the FUP credit path), capped and
      // truncation-flagged; see src/lib/usage-daily.ts for the bound reasoning.
      buildServiceDailyUsage(id, { days: 14 }),
      // ?months=N gates the per-month rollup (same shared walk, looser session
      // cap — a 24-month window is far more session-heavy). Absent → null, and
      // the response omits the block entirely (old consumers unaffected).
      months.months ? buildServiceMonthlyUsage(id, { months: months.months }) : Promise.resolve(null),
      db.subscription.findMany({
        where: { serviceId: id, customerAccountId: caller.account.id, voucherId: { not: null } },
        include: { voucher: { select: { code: true, status: true, soldAt: true, redeemedAt: true, expiresAt: true } }, product: { select: { name: true, code: true } } },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
    ]);
    return ok({
      service: summary,
      sessions: sessions.map((s) => ({
        username: s.username, framedIp: s.framedIp, status: s.status,
        startedAt: s.startedAt.toISOString(), lastUpdateAt: s.lastUpdateAt?.toISOString() ?? null, stoppedAt: s.stoppedAt?.toISOString() ?? null,
        sessionTimeSec: s.sessionTimeSec,
        // UI-UX 6.10: accounting is near-real-time, never presented as live
        accountingDelayNote: "Usage reflects the last accounting update (interim interval applies).",
        inputMb: Math.round(s.inputOctetsMb), outputMb: Math.round(s.outputOctetsMb),
      })),
      payments: payments.map((p) => ({ reference: p.reference, amountNaira: p.amount / 100, provider: p.provider, status: p.status, purpose: p.purpose, initiatedAt: p.initiatedAt.toISOString(), confirmedAt: p.confirmedAt?.toISOString() ?? null })),
      dailyUsage: {
        days: dailyUsage.days,
        truncated: dailyUsage.truncated,
        timeZone: "Africa/Lagos",
        derivedNote: "Per-day totals are deltas of cumulative RADIUS accounting counters — today's bar updates at each interim interval.",
      },
      ...(monthlyUsage
        ? {
            monthlyUsage: {
              months: monthlyUsage.months,
              truncated: monthlyUsage.truncated,
              timeZone: "Africa/Lagos",
              derivedNote: "Per-month totals are deltas of cumulative RADIUS accounting counters — the current month's bar updates at each interim interval.",
            },
          }
        : {}),
      voucherHistory: voucherHistory.flatMap((v) => v.voucher ? [{
        code: maskVoucherCode(v.voucher.code),
        status: v.voucher.status,
        soldAt: v.voucher.soldAt?.toISOString() ?? null,
        redeemedAt: v.voucher.redeemedAt?.toISOString() ?? null,
        expiresAt: v.voucher.expiresAt?.toISOString() ?? null,
        productName: v.product.name,
        productCode: v.product.code,
        subscriptionReference: v.reference,
        subscriptionStatus: v.status,
      }] : []),
    });
  });
}
