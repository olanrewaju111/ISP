// KPI-parity probe — agent sales report vs manager league vs finance ledger.
// (Agent adversarial deepening round, RUNBOOK §34 companion tool.)
//
// The platform computes agent money KPIs through THREE independent code paths
// that must agree for every agent, over any window:
//   (1) the per-agent sales report  — buildAgentReport (exact count/aggregate
//       queries + id-walk cost totals)
//   (2) the manager league table    — buildAgentsLeague (in-memory JS filter
//       over the full voucher set)
//   (3) the finance ledger          — WalletLedger (append-only; AGENT_STOCK
//       debits at purchase, AGENT_FUNDING credits) + AgentPayout records
// This probe recomputes everything from RAW table aggregates (path 0) and
// asserts parity across all of them, plus the wallet-level integrity identity
// (balance == ledger replay == chain head) that §6.5 calls the zero-drift proof.
//
// Any FAIL is a real drift: one of the paths disagrees with the ledger of
// record. WARN is advisory (semantics disclosure, not an arithmetic break).
//
// Usage: bun scripts/dev/probe-agent-kpi-parity.ts [--json <path>]
//        (writes a human report to stdout; optional machine summary JSON)
import { PrismaClient } from "../../src/lib/prisma-client";
import { buildAgentReport, PURCHASE_ID_CAP } from "@/lib/reports/agent";
import { buildAgentsLeague } from "@/lib/reports/agents";
import { buildFinanceReport } from "@/lib/reports/finance";
import { commissionAccrualKobo } from "@/lib/agent-params";
import { isRefRowFor } from "@/lib/payments/refund-math";

const db = new PrismaClient();

let pass = 0, warn = 0, fail = 0;
const failures: string[] = [];
const warnings: string[] = [];

function check(label: string, cond: unknown, detail?: string): boolean {
  const ok = Boolean(cond);
  if (ok) { pass++; console.log(`PASS  ${label}`); }
  else {
    fail++; failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
  return ok;
}
function advisory(label: string, detail: string): void {
  warn++; warnings.push(`${label} — ${detail}`);
  console.log(`WARN  ${label} — ${detail}`);
}
function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

const DAY = 864e5;
const now = new Date();
// Full-history window: parity must hold over LIFETIME, not only the default
// 30-day report window — a report that only reconciles recently is still a lie.
const LIFETIME = { from: new Date(0), to: now };
const TRAILING = { from: new Date(now.getTime() - 30 * DAY), to: now };
const windows: [string, { from: Date; to: Date }][] = [["LIFETIME", LIFETIME], ["TRAILING-30D", TRAILING]];

const agents = await db.agent.findMany({ orderBy: { code: "asc" } });
section(`AGENTS: ${agents.length}`);

// ---------------------------------------------------------------- per agent
for (const agent of agents) {
  for (const [wName, w] of windows) {
    const { from, to } = w;
    const win = { gte: from, lte: to };
    const tag = (s: string) => `${agent.code} [${wName}] ${s}`;

    // --- path (1): the report the agent sees
    const report = await buildAgentReport(agent.id, from, to, "day");

    // --- path (0): raw recompute straight off the tables
    const rawSold = await db.voucher.aggregate({
      where: { ownerAgentId: agent.id, soldAt: win },
      _count: { _all: true }, _sum: { retailPrice: true, wholesaleCost: true },
    });
    const rawRedeemed = await db.voucher.count({ where: { ownerAgentId: agent.id, redeemedAt: win } });
    const rawUnsold = await db.voucher.aggregate({
      where: { ownerAgentId: agent.id, status: { in: ["AVAILABLE", "PURCHASED"] } },
      _count: { _all: true }, _sum: { wholesaleCost: true },
    });
    const rawPurchaseTxns = await db.voucherTransaction.findMany({
      where: { agentId: agent.id, type: "PURCHASED_BY_AGENT", createdAt: win },
      select: { voucherId: true },
    });
    const rawPurchaseUnits = rawPurchaseTxns.length;
    const rawPurchaseCost = rawPurchaseTxns.length
      ? (await db.voucher.aggregate({ where: { id: { in: rawPurchaseTxns.map((r) => r.voucherId) } }, _sum: { wholesaleCost: true } }))._sum.wholesaleCost ?? 0
      : 0;

    check(tag("sold units: report == raw"), report.kpis.vouchersSold === rawSold._count._all,
      `report=${report.kpis.vouchersSold} raw=${rawSold._count._all}`);
    check(tag("gross sales: report == raw"), Math.round(report.kpis.grossSalesNaira * 100) === (rawSold._sum.retailPrice ?? 0),
      `report=${report.kpis.grossSalesNaira} raw=${(rawSold._sum.retailPrice ?? 0) / 100}`);
    check(tag("gross margin: report == raw"), Math.round(report.kpis.grossMarginNaira * 100) === (rawSold._sum.retailPrice ?? 0) - (rawSold._sum.wholesaleCost ?? 0),
      `report=${report.kpis.grossMarginNaira} raw=${((rawSold._sum.retailPrice ?? 0) - (rawSold._sum.wholesaleCost ?? 0)) / 100}`);
    check(tag("redeemed: report == raw"), report.kpis.vouchersRedeemed === rawRedeemed,
      `report=${report.kpis.vouchersRedeemed} raw=${rawRedeemed}`);
    check(tag("stock units: report == raw"), report.kpis.availableStock === rawUnsold._count._all,
      `report=${report.kpis.availableStock} raw=${rawUnsold._count._all}`);
    check(tag("stock cost-at-risk: report == raw"), Math.round(report.stock.totals.costAtRiskNaira * 100) === (rawUnsold._sum.wholesaleCost ?? 0),
      `report=${report.stock.totals.costAtRiskNaira} raw=${(rawUnsold._sum.wholesaleCost ?? 0) / 100}`);
    check(tag("purchase units: report == raw"), report.purchases.totals.units === rawPurchaseUnits,
      `report=${report.purchases.totals.units} raw=${rawPurchaseUnits}`);
    // Exact total is assertable while the id-walk stays under its cap — display
    // truncation (rows capped at 100) does NOT affect the aggregate.
    if (rawPurchaseUnits <= PURCHASE_ID_CAP) {
      check(tag("wholesale purchases: report == raw"), Math.round(report.kpis.wholesalePurchasesNaira * 100) === rawPurchaseCost,
        `report=${report.kpis.wholesalePurchasesNaira} raw=${rawPurchaseCost / 100}`);
    } else {
      advisory(tag("wholesale purchases"), `window units ${rawPurchaseUnits} exceed the report's id-walk cap (${PURCHASE_ID_CAP}) — report total covers only the capped ids; exact total not assertable`);
    }
    check(tag("sell-through: report == raw"), report.kpis.sellThroughPct === (rawPurchaseUnits ? +((rawSold._count._all / rawPurchaseUnits) * 100).toFixed(1) : 0),
      `report=${report.kpis.sellThroughPct} raw=${rawPurchaseUnits ? +((rawSold._count._all / rawPurchaseUnits) * 100).toFixed(1) : 0}`);
    // Internal consistency: the sales section total must equal the KPI headline.
    check(tag("sales section total == kpi"), Math.round(report.sales.totals.grossSalesNaira * 100) === Math.round(report.kpis.grossSalesNaira * 100),
      `section=${report.sales.totals.grossSalesNaira} kpi=${report.kpis.grossSalesNaira}`);

    // --- path (2): the manager league row for this agent
    const league = await buildAgentsLeague(from, to);
    const row = league.leagueTable.find((r) => r.agentId === agent.id);
    if (!row) {
      check(tag("league row present"), false, "league table has no row for this agent");
      continue;
    }
    check(tag("league sold == report sold"), row.soldInRange === report.kpis.vouchersSold,
      `league=${row.soldInRange} report=${report.kpis.vouchersSold}`);
    check(tag("league gross sales == report"), Math.round(row.grossSalesNaira * 100) === Math.round(report.kpis.grossSalesNaira * 100),
      `league=${row.grossSalesNaira} report=${report.kpis.grossSalesNaira}`);
    check(tag("league gross margin == report"), Math.round(row.grossMarginNaira * 100) === Math.round(report.kpis.grossMarginNaira * 100),
      `league=${row.grossMarginNaira} report=${report.kpis.grossMarginNaira}`);
    check(tag("league stock-in-hand == report stock"), row.stockInHand === report.kpis.availableStock,
      `league=${row.stockInHand} report=${report.kpis.availableStock}`);
    check(tag("league purchased-in-window == report purchase units"), row.purchasedInRange === report.purchases.totals.units,
      `league=${row.purchasedInRange} report=${report.purchases.totals.units}`);
    check(tag("league sell-through == report"), row.sellThroughPct === report.kpis.sellThroughPct,
      `league=${row.sellThroughPct} report=${report.kpis.sellThroughPct}`);
    // Commission accrual: gross margin × the agent's stored rate, exactly.
    const expectCommission = +(((rawSold._sum.retailPrice ?? 0) - (rawSold._sum.wholesaleCost ?? 0)) * agent.commissionRate / 100).toFixed(2);
    check(tag("league commission accrual == margin×rate"), row.commissionAccrualNaira === expectCommission,
      `league=${row.commissionAccrualNaira} expected=${expectCommission}`);

    // --- path (3): the finance ledger of record
    const wallet = await db.wallet.findUnique({ where: { agentId: agent.id } });
    if (!wallet) {
      check(tag("agent wallet exists"), false, "no Wallet row for this agent — prepaid channel cannot function");
      continue;
    }
    const ledger = await db.walletLedger.findMany({
      where: { walletId: wallet.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const committed = ledger.filter((l) => l.status === "COMMITTED");
    const replay = committed.reduce((s, l) => s + (l.direction === "CREDIT" ? l.amount : -l.amount), 0);
    check(tag("wallet balance == ledger replay (zero-drift)"), wallet.balance === replay,
      `balance=${wallet.balance} replay=${replay}`);
    const head = committed[committed.length - 1];
    check(tag("wallet balance == chain head"), head ? head.balanceAfter === wallet.balance : wallet.balance === 0,
      `head=${head?.balanceAfter ?? "(no rows)"} balance=${wallet.balance}`);
    check(tag("chain continuity + non-negative"), committed.every((l, i) =>
      l.balanceAfter >= 0 && (i === 0 || l.balanceAfter === committed[i - 1]!.balanceAfter + (l.direction === "CREDIT" ? l.amount : -l.amount))),
      "each committed row must continue the previous balance and never go negative");
    const rawFundingCredits = committed.filter((l) => l.type === "FUNDING" || l.type === "AGENT_FUNDING").reduce((s, l) => s + l.amount, 0);
    check(tag("totalFunded == Σ funding credits"), wallet.totalFunded === rawFundingCredits,
      `totalFunded=${wallet.totalFunded} credits=${rawFundingCredits}`);
    const rawDebits = committed.filter((l) => l.direction === "DEBIT").reduce((s, l) => s + l.amount, 0);
    check(tag("totalSpent == Σ committed debits"), wallet.totalSpent === rawDebits,
      `totalSpent=${wallet.totalSpent} debits=${rawDebits}`);
    // THE report↔ledger reconciliation: wholesale purchases recognised by the
    // report must equal the AGENT_STOCK money that actually left the wallet.
    const stockDebits = committed
      .filter((l) => l.type === "AGENT_STOCK" && l.createdAt >= from && l.createdAt <= to)
      .reduce((s, l) => s + l.amount, 0);
    check(tag("ledger AGENT_STOCK window == report wholesale purchases"), stockDebits === Math.round(report.kpis.wholesalePurchasesNaira * 100),
      `ledger=${stockDebits / 100} report=${report.kpis.wholesalePurchasesNaira}`);
  }

  // --- BR-012 spend accumulator (current month semantics)
  const monthKey = now.toISOString().slice(0, 7);
  const monthStart = new Date(`${monthKey}-01T00:00:00.000Z`);
  const monthTxns = await db.voucherTransaction.findMany({
    where: { agentId: agent.id, type: "PURCHASED_BY_AGENT", createdAt: { gte: monthStart, lte: now } },
    select: { voucherId: true },
  });
  const monthCost = monthTxns.length
    ? (await db.voucher.aggregate({ where: { id: { in: monthTxns.map((r) => r.voucherId) } }, _sum: { wholesaleCost: true } }))._sum.wholesaleCost ?? 0
    : 0;
  const effectiveSpend = agent.spendMonth === monthKey ? agent.monthlySpendKobo : 0;
  check(`${agent.code} [MONTH] spend accumulator == current-month txn cost (BR-012)`, effectiveSpend === monthCost,
    `accumulator=${effectiveSpend} txns=${monthCost}`);

  // --- ledger ↔ transaction cross-link (§34 round 2): orphan/double-count hunt.
  // Every production-era PURCHASED_BY_AGENT note carries "— ledger <REF>";
  // per REF, Σ referenced voucher wholesale costs must equal the AGENT_STOCK
  // debit exactly, and every non-repair AGENT_STOCK debit must be claimed.
  const walletLifetime = await db.wallet.findUnique({ where: { agentId: agent.id } });
  if (walletLifetime) {
    check(`${agent.code} wallet currency NGN (ledger is single-currency kobo)`, walletLifetime.currency === "NGN", walletLifetime.currency);
    const stockRows = await db.walletLedger.findMany({ where: { walletId: walletLifetime.id, type: "AGENT_STOCK" } });
    const purchaseTxns = await db.voucherTransaction.findMany({
      where: { agentId: agent.id, type: "PURCHASED_BY_AGENT" },
      include: { voucher: { select: { wholesaleCost: true } } },
    });
    const txRef = (note: string | null) => /ledger\s+([A-Za-z0-9-]+)/.exec(note ?? "")?.[1] ?? null;
    const refMoney = new Map<string, number>();
    const refSet = new Set<string>();
    let legacyTxns = 0;
    for (const t of purchaseTxns) {
      const ref = txRef(t.note);
      if (!ref) { legacyTxns++; continue; }
      refSet.add(ref);
      refMoney.set(ref, (refMoney.get(ref) ?? 0) + t.voucher.wholesaleCost);
    }
    const committedStock = stockRows.filter((l) => l.status === "COMMITTED");
    const committedRefs = new Set(committedStock.map((l) => l.reference));
    const repair = committedStock.filter((l) => l.reference.startsWith("AGS-REPAIR-"));
    const linked = committedStock.filter((l) => !l.reference.startsWith("AGS-REPAIR-"));
    const missingRefs = [...refSet].filter((r) => !committedRefs.has(r));
    check(`${agent.code} [LEDGER-LINK] every referenced purchase settles against a committed AGENT_STOCK row`, missingRefs.length === 0,
      missingRefs.length ? `${missingRefs.length} referenced ledger ref(s) missing: ${missingRefs.slice(0, 5).join(", ")}` : undefined);
    const mismatched = linked.filter((l) => refMoney.has(l.reference) && refMoney.get(l.reference) !== l.amount);
    check(`${agent.code} [LEDGER-LINK] per-reference money matches (Σ voucher costs == ledger amount)`, mismatched.length === 0,
      mismatched.length ? mismatched.slice(0, 5).map((l) => `${l.reference}: ledger=${l.amount} txns=${refMoney.get(l.reference)}`).join("; ") : undefined);
    // THE money-level double-settle guard (§34 round 2): Σ committed AGENT_STOCK
    // must equal Σ wholesale cost over ALL purchase txns — catches both a
    // purchase settled twice (ledger > txns) and a purchase never settled
    // (ledger < txns). Row-level link notes are legacy-shaped on seeded data,
    // so this identity — not note linkage — is the source of truth.
    const allTxnMoney = purchaseTxns.reduce((s, t) => s + t.voucher.wholesaleCost, 0);
    const stockTotal = committedStock.reduce((s, l) => s + l.amount, 0);
    check(`${agent.code} [LEDGER-LINK] Σ AGENT_STOCK money == Σ purchase-txn wholesale cost (double-settle guard)`, stockTotal === allTxnMoney,
      `ledger=${stockTotal} txns=${allTxnMoney}`);
    // Repair rows must settle EXACTLY the purchases not settled by explicit
    // rows — the §34 repair wrote one row for the remainder; if a repair ever
    // oversettles (e.g. re-settles rows that already carry their own debit)
    // this identity breaks and the ledger double-counts real money.
    if (repair.length > 0) {
      const explicitTotal = linked.reduce((s, l) => s + l.amount, 0);
      const repairTotal = repair.reduce((s, l) => s + l.amount, 0);
      check(`${agent.code} [LEDGER-LINK] repair rows settle exactly the unclaimed remainder (no double-settle)`, repairTotal === allTxnMoney - explicitTotal,
        `repair=${repairTotal} expected=${allTxnMoney - explicitTotal}`);
    }
    const claimedRows = linked.filter((l) => refMoney.has(l.reference)).length;
    const legacyRows = linked.length - claimedRows;
    if (legacyTxns > 0 || repair.length > 0 || legacyRows > 0) {
      console.log(`INFO  ${agent.code} [LEDGER-LINK] row decomposition: ${claimedRows} ref-linked, ${legacyRows} legacy rows (pre-note-format, money still counted above), ${repair.length} repair row(s); ${legacyTxns} txn(s) without ledger reference in note`);
    }
  }

  // --- payouts: released money vs accrued margin (lifetime, per kind)
  const payouts = await db.agentPayout.findMany({ where: { agentId: agent.id } });
  const by = (kind: string, status: string) => payouts.filter((p) => p.kind === kind && p.status === status).reduce((s, p) => s + p.amount, 0);
  const commPaid = by("COMMISSION", "PAID");
  const commRecorded = by("COMMISSION", "RECORDED");
  const wsPaid = by("WHOLESALE_SETTLEMENT", "PAID");
  const wsRecorded = by("WHOLESALE_SETTLEMENT", "RECORDED");
  const cancelledRows = payouts.filter((p) => p.status === "CANCELLED").length;
  console.log(`INFO  ${agent.code} payouts: COMMISSION PAID=${commPaid / 100} RECORDED=${commRecorded / 100} | WHOLESALE_SETTLEMENT PAID=${wsPaid / 100} RECORDED=${wsRecorded / 100} | CANCELLED rows=${cancelledRows}`);
  const lifeReport = await buildAgentReport(agent.id, LIFETIME.from, LIFETIME.to, "day");
  const lifeMarginKobo = Math.round(lifeReport.kpis.grossMarginNaira * 100);
  // Same accrual definition the payouts API ceiling enforces
  // (commissionAccrualKobo): margin kobo × rate, rounded to the kobo —
  // ceiling and probe can never disagree on the boundary.
  const lifeAccrualKobo = commissionAccrualKobo(lifeMarginKobo, agent.commissionRate);
  check(`${agent.code} [PAYOUT] RECORDED commission ≤ accrual − PAID (ceiling invariant)`, commRecorded <= Math.max(0, lifeAccrualKobo - commPaid),
    `recorded=${commRecorded / 100} paid=${commPaid / 100} accrual=${lifeAccrualKobo / 100}`);
  if (commPaid > lifeAccrualKobo) {
    advisory(`${agent.code} payouts`, `lifetime PAID commission ${(commPaid / 100).toFixed(2)} exceeds lifetime accrual at current rate (${(lifeAccrualKobo / 100).toFixed(2)}) — legacy overhang predating the §34 accrual ceiling (the payouts API now rejects over-accrual RECORDED entries); verify settlement approvals`);
  }
}

// ------------------------------------------------- finance report cross-check
section("FINANCE REPORT CROSS-CHECK (LIFETIME)");
const fin = await buildFinanceReport(LIFETIME.from, LIFETIME.to);
let sumAgentPurchasesKobo = 0;
let sumAgentSalesKobo = 0;
for (const agent of agents) {
  const r = await buildAgentReport(agent.id, LIFETIME.from, LIFETIME.to, "day");
  sumAgentPurchasesKobo += Math.round(r.kpis.wholesalePurchasesNaira * 100);
  sumAgentSalesKobo += Math.round(r.kpis.grossSalesNaira * 100);
}
check("finance agentWholesaleNaira == Σ agent report wholesale purchases", Math.round(fin.kpis.agentWholesaleNaira * 100) === sumAgentPurchasesKobo,
  `finance=${fin.kpis.agentWholesaleNaira} Σreports=${sumAgentPurchasesKobo / 100}`);
// channelSalesRecordedNaira is PLATFORM-WIDE channel retail (agent channel +
// direct/walk-in sales outside agents) restricted to vouchers currently
// SOLD/REDEEMED. Parity: it must equal the raw platform Σ; the agent-channel
// slice must equal Σ agent reports unless units were sold-then-expired (which
// the agent reports still count — a disclosed definition gap, not drift).
const LIFE = { gte: LIFETIME.from, lte: LIFETIME.to };
const finSalesRaw = await db.voucher.aggregate({
  _sum: { retailPrice: true },
  where: { status: { in: ["SOLD", "REDEEMED"] }, soldAt: LIFE },
});
check("finance channelSalesRecordedNaira == raw platform Σ (SOLD|REDEEMED, soldAt∈W)", Math.round(fin.kpis.channelSalesRecordedNaira * 100) === (finSalesRaw._sum.retailPrice ?? 0),
  `finance=${fin.kpis.channelSalesRecordedNaira} raw=${(finSalesRaw._sum.retailPrice ?? 0) / 100}`);
const agentOwnedFinSales = await db.voucher.aggregate({
  _sum: { retailPrice: true },
  where: { status: { in: ["SOLD", "REDEEMED"] }, soldAt: LIFE, ownerAgentId: { in: agents.map((a) => a.id) } },
});
const agentOwnedFinKobo = agentOwnedFinSales._sum.retailPrice ?? 0;
if (agentOwnedFinKobo === sumAgentSalesKobo) {
  check("agent-channel slice of finance channel sales == Σ agent report gross sales", true);
} else {
  const soldExpired = await db.voucher.count({
    where: { ownerAgentId: { in: agents.map((a) => a.id) }, soldAt: LIFE, status: { notIn: ["SOLD", "REDEEMED"] } },
  });
  advisory("agent-channel slice of finance channel sales vs Σ agent reports",
    `finance slice=${agentOwnedFinKobo / 100} Σreports=${sumAgentSalesKobo / 100}; ${soldExpired} agent unit(s) sold-then-(expired|other) are counted by the agent report but excluded from the finance total (definition gap — finance counts only currently SOLD/REDEEMED)`);
}

// ------------------------------------------------- league KPIs
section("LEAGUE HEADER KPIs (LIFETIME)");
const league = await buildAgentsLeague(LIFETIME.from, LIFETIME.to);
const rawStockAll = await db.voucher.count({ where: { ownerAgentId: { in: agents.map((a) => a.id) }, status: { in: ["AVAILABLE", "PURCHASED"] } } });
check("league header stockInHand == raw unsold across agents", league.kpis.stockInHand === rawStockAll,
  `league=${league.kpis.stockInHand} raw=${rawStockAll}`);
check("league header unitsSold == Σ league rows", league.kpis.unitsSold === league.leagueTable.reduce((s, r) => s + r.soldInRange, 0));

// ════════════════════════════════════════════════ payment cycle parity (§34 r3)
// The three SALE rails and where their money lands:
//   (a) agent cash retail  — agentSellVoucher: NO ledger row BY DESIGN (settles
//       off-platform; finance §2.2 discloses this as channelSalesNote);
//   (b) portal direct sale — Payment purpose VOUCHER_PURCHASE: settles as a
//       direct payment, NO wallet credit, NO FUND- row (the sweep-3
//       sale-vs-funding fix); proof is the SOLD_TO_CUSTOMER activation txn
//       whose note carries #<ref>#;
//   (c) wallet-funded      — Payment (WALLET_FUNDING & co): EXACTLY ONE
//       FUND-<ref> COMMITTED credit on settlement, amount == payment.amount.
// Any deviation is double-counting (row without event) or missing money
// (event without row) — the classes this section hunts across ALL payments.
section("PAYMENT CYCLE PARITY (LIFETIME, all payments)");
// Sweep round 3 (2026-11-24, RUNBOOK §30) rewired two settlement behaviours:
// portal voucher sales stopped crediting the walk-in wallet (sale-vs-funding),
// and FUND-<ref> attribution had fully replaced the legacy WLT- convention.
// Payments minted BEFORE that epoch are fixture/legacy data: the probe
// DISCLOSES their anomalies as advisories (operators decide on repairs) and
// only FAILs on post-epoch rows, where the current code is the only writer.
const SWEEP3_EPOCH = new Date("2026-11-24T00:00:00.000Z");
const isLegacy = (p: { initiatedAt: Date }) => p.initiatedAt < SWEEP3_EPOCH;
const payments = await db.payment.findMany({ orderBy: { initiatedAt: "asc" } });
console.log(`INFO  payments: ${payments.length} total (${payments.filter((p) => p.status === "SUCCESSFUL").length} successful, ${payments.filter((p) => p.status === "REFUNDED").length} refunded, ${payments.filter((p) => p.status === "REVERSED").length} reversed); sweep-3 epoch ${SWEEP3_EPOCH.toISOString().slice(0, 10)}`);
const payByRef = new Map(payments.map((p) => [p.reference, p]));
const isFundRowFor = (paymentRef: string, ledgerRef: string) => ledgerRef === `FUND-${paymentRef}`;

const fundRows = await db.walletLedger.findMany({ where: { reference: { startsWith: "FUND-PAY-" } }, orderBy: { createdAt: "asc" } });
const refundRows = await db.walletLedger.findMany({ where: { reference: { startsWith: "REF-PAY-" } } });
const activationTxns = await db.voucherTransaction.findMany({
  where: { type: "SOLD_TO_CUSTOMER", note: { contains: "Portal purchase #" } },
  include: { voucher: { select: { retailPrice: true, code: true } } },
});
// Boundary-safe extraction, aligned with the PRODUCTION matchers (refund-math):
// notes carry `Portal purchase #PAY-000123#` (# guards against prefix
// collision); REF- rows are attributed with isRefRowFor over the known payment
// references (longest match first), because the refund rail accepts BOTH the
// sequenced form (REF-<ref>-2) and free-form suffixes (REF-<ref>-<hex>) that
// the current refundLedgerReference/nextRefundSeq code legitimately reads back.
const refOfActivation = (note: string | null) => /#(PAY-\d{6})#/.exec(note ?? "")?.[1] ?? null;
const payRefsDesc = [...payByRef.keys()].filter((r) => /^PAY-\d{6}$/.test(r)).sort((a, b) => b.length - a.length);
const refOfRefRow = (r: string) => payRefsDesc.find((p) => isRefRowFor(p, r)) ?? null;

const actByRef = new Map<string, typeof activationTxns>();
for (const t of activationTxns) {
  const ref = refOfActivation(t.note);
  if (!ref) { check("portal activation note parseable", false, `txn ${t.id} note without a #PAY-###### ref: ${(t.note ?? "").slice(0, 80)}`); continue; }
  const list = actByRef.get(ref) ?? [];
  list.push(t);
  actByRef.set(ref, list);
}
const fundByRef = new Map<string, typeof fundRows>();
for (const r of fundRows) {
  const ref = r.reference.slice("FUND-".length);
  if (!/^PAY-\d{6}$/.test(ref)) { check("FUND- row parses to a payment reference", false, r.reference); continue; }
  const list = fundByRef.get(ref) ?? [];
  list.push(r);
  fundByRef.set(ref, list);
}
const refundByRef = new Map<string, typeof refundRows>();
for (const r of refundRows) {
  const ref = refOfRefRow(r.reference);
  if (!ref) { check("REF- row parses to a payment reference", false, r.reference); continue; }
  const list = refundByRef.get(ref) ?? [];
  list.push(r);
  refundByRef.set(ref, list);
}

// ---- rail (b): portal direct sales — activation proof, never a wallet credit
const portalSales = payments.filter((p) => p.purpose.startsWith("VOUCHER_PURCHASE"));
console.log(`INFO  portal-sale rail: ${portalSales.length} payment(s) purpose VOUCHER_PURCHASE (${portalSales.filter((p) => p.status === "SUCCESSFUL").length} successful)`);
let legacySaleFundRows = 0;
for (const p of portalSales) {
  if (p.status === "SUCCESSFUL") {
    const acts = actByRef.get(p.reference) ?? [];
    check(`portal sale ${p.reference}: exactly one activation txn (payment ↔ sale 1:1)`, acts.length === 1,
      `${acts.length} activation txn(s)${acts.length === 0 ? " — settlement without sale proof (PORTAL_ACTIVATION_FAILED audit / status-poll self-heal should explain)" : ""}`);
    if (fundByRef.has(p.reference)) {
      if (isLegacy(p)) {
        legacySaleFundRows++;
        advisory(`portal sale ${p.reference} (legacy)`, `settled ${p.initiatedAt.toISOString().slice(0, 10)}, BEFORE the sweep-3 sale-vs-funding fix: carries ${fundByRef.get(p.reference)!.length} FUND- row(s) — value double-booked on the walk-in wallet under the old convention; operator decides on a compensating ADJUSTMENT (spendable-funding liability vs sale already recognised)`);
      } else {
        check(`portal sale ${p.reference}: NO FUND- ledger row (sale ≠ funding)`, false,
          `${fundByRef.get(p.reference)!.length} funding row(s) on a POST-sweep-3 sale — double-books the value (regression of the sweep-3 sale-vs-funding fix)`);
      }
    }
    if (acts.length === 1) {
      check(`portal sale ${p.reference}: activated voucher retail == payment amount`, acts[0]!.voucher.retailPrice === p.amount,
        `voucher=${acts[0]!.voucher.retailPrice / 100} payment=${p.amount / 100}`);
    }
  } else if (p.status === "REVERSED") {
    const acts = actByRef.get(p.reference) ?? [];
    check(`portal reversal ${p.reference}: no activation exists (stock must not sell after a reversal)`, acts.length === 0,
      `${acts.length} activation txn(s) on a REVERSED payment — money left with no entitlement record or vice versa`);
    check(`portal reversal ${p.reference}: NO FUND- row (reversal wrote no credit)`, !fundByRef.has(p.reference),
      fundByRef.has(p.reference) ? `${fundByRef.get(p.reference)!.length} funding row(s) on a reversed sale` : undefined);
  }
}
if (legacySaleFundRows > 0) {
  console.log(`INFO  ${legacySaleFundRows} pre-sweep-3 portal sale(s) carry legacy FUND- rows — disclosed above, excluded from the regression check`);
}
// Reverse direction: every activation maps to a real, SUCCESSFUL portal payment
for (const [ref, acts] of actByRef) {
  const p = payByRef.get(ref);
  if (!p) { check(`activation txn maps to a payment`, false, `${acts.length} txn(s) carry #${ref}# but no Payment row exists — orphan sale proof`); continue; }
  check(`activation ${ref}: payment purpose is VOUCHER_PURCHASE`, p.purpose.startsWith("VOUCHER_PURCHASE"), p.purpose);
  check(`activation ${ref}: payment is SUCCESSFUL`, p.status === "SUCCESSFUL", `status=${p.status}`);
}

// ---- rail (c): wallet-funded payments — exactly one credit, exact amount
// A FUND- row proves the money WAS settled once (then optionally refunded), so
// SUCCESSFUL and REFUNDED both legitimately carry one; every other status must
// have none. Pre-linkage payments (walletId null, legacy WLT- convention) have
// no attributable row by design — disclosed as a legacy advisory, not a FAIL.
const fundable = payments.filter((p) => !p.purpose.startsWith("VOUCHER_PURCHASE"));
console.log(`INFO  funding rail: ${fundable.length} wallet-purpose payment(s); FUND- rows: ${fundRows.length}`);
let legacyUnlinked = 0;
for (const p of fundable) {
  const rows = fundByRef.get(p.reference) ?? [];
  if (p.status === "SUCCESSFUL" || p.status === "REFUNDED") {
    if (rows.length === 0) {
      if (p.walletId === null || isLegacy(p)) {
        legacyUnlinked++;
      } else {
        check(`funding ${p.reference}: exactly one FUND- credit on settlement`, false,
          "successful settlement with NO funding row — money recognised by the payment funnel but missing from the ledger");
      }
    } else {
      check(`funding ${p.reference}: exactly one FUND- credit on settlement`, rows.length === 1,
        `${rows.length} rows — duplicate credit risk`);
      if (rows.length === 1) {
        const row = rows[0]!;
        check(`funding ${p.reference}: row amount == payment amount`, row.amount === p.amount, `ledger=${row.amount / 100} payment=${p.amount / 100}`);
        check(`funding ${p.reference}: row is a COMMITTED FUNDING credit`, row.direction === "CREDIT" && row.type === "FUNDING" && row.status === "COMMITTED",
          `direction=${row.direction} type=${row.type} status=${row.status}`);
        // Partial refunds keep the payment SUCCESSFUL — refund rows themselves are
        // validated in the refund-rail block below, not here.
      }
    }
  } else {
    if (rows.length > 0) {
      if (isLegacy(p)) {
        advisory(`funding ${p.reference} (legacy)`, `${p.status} payment carries ${rows.length} FUND- row(s) from before the sweep-3 epoch (${p.initiatedAt.toISOString().slice(0, 10)}) — fixture-era money credited without a surviving successful settlement; operator decides on a compensating adjustment`);
      } else {
        check(`funding ${p.reference}: no FUND- row before confirmation (${p.status})`, false,
          `${rows.length} credit row(s) on a ${p.status} payment — money credited without a verified settlement`);
      }
    }
  }
}
if (legacyUnlinked > 0) {
  advisory("pre-linkage funding payments", `${legacyUnlinked} payment(s) settled under the legacy WLT- convention (walletId null or pre-sweep-3): their funding is not attributable by FUND-<ref>; the receipt's linkedToWallet=false honesty covers these — NOT a regression`);
}
// Reverse: every FUND- row maps to a real wallet payment that was settled once.
// Legacy payments are skipped here — their anomalies are already disclosed by
// the forward-direction advisories above (same rows, same evidence); strict
// SUCCESSFUL/REFUNDED enforcement applies only to post-sweep-3 rows.
let legacyReverseSkips = 0;
for (const [ref, rows] of fundByRef) {
  const p = payByRef.get(ref);
  if (!p) { check("FUND- row maps to a payment", false, `${rows.length} row(s) for ${ref} — phantom credit with no payment`); continue; }
  if (isLegacy(p)) { legacyReverseSkips++; continue; }
  check(`FUND- ${ref}: payment not a portal sale`, !p.purpose.startsWith("VOUCHER_PURCHASE"), p.purpose);
  check(`FUND- ${ref}: payment was settled (SUCCESSFUL or REFUNDED)`, ["SUCCESSFUL", "REFUNDED"].includes(p.status), `status=${p.status}`);
}
if (legacyReverseSkips > 0) {
  console.log(`INFO  ${legacyReverseSkips} legacy FUND- row(s) skipped in the reverse check — forward advisories already carry the evidence`);
}

// ---- refund rail: rows attach to real payments, never over-refund
for (const [ref, rows] of refundByRef) {
  const p = payByRef.get(ref);
  if (!p) { check("REF- row maps to a payment", false, `${rows.length} refund row(s) for ${ref} — refund with no payment`); continue; }
  const refundedKobo = rows.reduce((s, r) => s + r.amount, 0);
  check(`refund ${ref}: all rows are CREDIT REFUND and committed`, rows.every((r) => r.direction === "CREDIT" && r.type === "REFUND" && r.status === "COMMITTED"),
    rows.filter((r) => !(r.direction === "CREDIT" && r.type === "REFUND" && r.status === "COMMITTED")).length + " malformed row(s)");
  check(`refund ${ref}: Σ refunds ≤ original amount (never over-refunded)`, refundedKobo <= p.amount,
    `refunded=${refundedKobo / 100} original=${p.amount / 100}`);
  check(`refund ${ref}: refund only from a settled state`, ["SUCCESSFUL", "REFUNDED"].includes(p.status), `status=${p.status}`);
  if (p.status === "REFUNDED") {
    check(`refund ${ref}: full flip means Σ refunds == original amount`, refundedKobo === p.amount,
      `refunded=${refundedKobo / 100} original=${p.amount / 100}`);
  }
}

// ---- phantom ledger types: declared but never written in v1
const phantomSale = await db.walletLedger.count({ where: { type: "VOUCHER_SALE" } });
const phantomReversal = await db.walletLedger.count({ where: { type: "REVERSAL" } });
check("no VOUCHER_SALE ledger rows (no writer in v1 — portal sales settle as direct payments, agent retail off-platform)", phantomSale === 0,
  `${phantomSale} row(s) of a type NO code path writes — investigate before trusting the finance revenue table`);
check("no REVERSAL ledger rows (reversals flip Payment.status; the wallet rail is untouched)", phantomReversal === 0,
  `${phantomReversal} row(s) of a type NO code path writes`);
const finLife = await buildFinanceReport(LIFETIME.from, LIFETIME.to);
const vsRow = finLife.revenueRecognition.find((r) => r.type === "VOUCHER_SALE");
check("finance VOUCHER_SALE revenue row renders the ledger truth", phantomSale === 0 ? (vsRow?.debitNaira ?? -1) === 0 : (vsRow?.debitNaira ?? 0) > 0,
  `ledger rows=${phantomSale}, finance row=${vsRow?.debitNaira ?? "missing"} — the finance table must never imply a rail that never writes`);

// ---- currency across ALL wallets (customers + agents)
const allWallets = await db.wallet.findMany({ select: { id: true, currency: true, agentId: true, customerAccountId: true } });
check("every wallet (customer + agent) is NGN", allWallets.every((w) => w.currency === "NGN"),
  allWallets.filter((w) => w.currency !== "NGN").length + " non-NGN wallet(s) — the ledger is single-currency kobo");
check("every wallet has exactly one owner", allWallets.every((w) => Boolean(w.agentId) !== Boolean(w.customerAccountId)),
  allWallets.filter((w) => Boolean(w.agentId) === Boolean(w.customerAccountId)).length + " orphan/double-owned wallet(s)");

// ---- finance report TRAILING-30D cross-check + timing-straddle disclosure
section("FINANCE REPORT CROSS-CHECK (TRAILING-30D)");
const finT = await buildFinanceReport(TRAILING.from, TRAILING.to);
const win = { gte: TRAILING.from, lte: TRAILING.to };
const rawFundT = (await db.walletLedger.aggregate({
  where: { direction: "CREDIT", type: "FUNDING", createdAt: win }, _sum: { amount: true },
}))._sum.amount ?? 0;
check("TRAILING finance walletFundingNaira == raw FUNDING credits in window",
  Math.round(finT.kpis.walletFundingNaira * 100) === rawFundT,
  `finance=${finT.kpis.walletFundingNaira} raw=${rawFundT / 100}`);
const rawRevDebitsT = (await db.walletLedger.aggregate({
  where: { direction: "DEBIT", type: { in: ["PURCHASE", "RENEWAL", "VOUCHER_SALE"] }, createdAt: win }, _sum: { amount: true },
}))._sum.amount ?? 0;
const rawRevCreditsT = (await db.walletLedger.aggregate({
  where: { direction: "CREDIT", type: { in: ["REFUND", "REVERSAL"] }, createdAt: win }, _sum: { amount: true },
}))._sum.amount ?? 0;
check("TRAILING finance revenueRecognisedNaira == raw (revenue debits − refund/reversal credits) in window",
  Math.round(finT.kpis.revenueRecognisedNaira * 100) === rawRevDebitsT - rawRevCreditsT,
  `finance=${finT.kpis.revenueRecognisedNaira} raw=${(rawRevDebitsT - rawRevCreditsT) / 100}`);
const rawSuccT = payments.filter((p) => p.status === "SUCCESSFUL" && p.initiatedAt >= TRAILING.from && p.initiatedAt <= TRAILING.to);
check("TRAILING finance providerSettlementNaira == Σ successful payments initiated in window",
  Math.round(finT.kpis.providerSettlementNaira * 100) === rawSuccT.reduce((s, p) => s + p.amount, 0),
  `finance=${finT.kpis.providerSettlementNaira} raw=${rawSuccT.reduce((s, p) => s + p.amount, 0) / 100}`);
// Timing-straddle disclosure: the funding KPI reads LEDGER createdAt, the
// payment funnel reads Payment.initiatedAt — a payment settled after midnight
// lands in different windows on the two clocks. Counted, not failed: this is
// a definition boundary, documented so nobody "fixes" it into a double-count.
const straddleFwd = rawSuccT.filter((p) => {
  const rows = fundByRef.get(p.reference) ?? [];
  return rows.some((r) => r.createdAt < TRAILING.from || r.createdAt > TRAILING.to);
}).length;
const straddleBack = fundRows.filter((r) => r.createdAt >= TRAILING.from && r.createdAt <= TRAILING.to && (() => {
  const p = payByRef.get(r.reference.slice(4));
  return p ? p.initiatedAt < TRAILING.from || p.initiatedAt > TRAILING.to : false;
})()).length;
if (straddleFwd > 0 || straddleBack > 0) {
  advisory("initiatedAt vs ledger-createdAt window straddle",
    `${straddleFwd} payment(s) initiated in-window whose FUND row falls outside, ${straddleBack} FUND row(s) in-window whose payment initiated outside — funding KPI reads ledger time, funnel reads initiated time; boundary events straddle by definition`);
} else {
  console.log("INFO  no initiatedAt/ledger-createdAt window straddle in TRAILING-30D");
}


// ------------------------------------------------------------------ summary
section("SUMMARY");
console.log(`PASS ${pass}  WARN ${warn}  FAIL ${fail}`);
if (failures.length) {
  console.log("\nFAILURES:");
  for (const f of failures) console.log(`  - ${f}`);
}
if (warnings.length) {
  console.log("\nWARNINGS:");
  for (const w of warnings) console.log(`  - ${w}`);
}
await db.$disconnect();
process.exit(fail ? 1 : 0);
