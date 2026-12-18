// Finance sales report builder — HFX-ISP-RPT-001 chapter 6.
// Revenue recognition, funding, payment funnel, liabilities with the zero-drift
// integrity proof, agent wholesale reconciliation and the exception taxonomy.
import { db } from "@/lib/db";
import { lagosMonthKey, startOfLagosMonth } from "@/lib/usage-monthly";

export type FinanceReport = Awaited<ReturnType<typeof buildFinanceReport>>;

export async function buildFinanceReport(from: Date, to: Date, provider?: string) {
  const ledger = await db.walletLedger.findMany({
    where: { createdAt: { gte: from, lte: to } },
    include: { wallet: { select: { id: true } } },
  });
  const payments = await db.payment.findMany({
    where: { initiatedAt: { gte: from, lte: to }, ...(provider ? { provider } : {}) },
  });

  const sum = (rows: typeof ledger, dir: string, types?: string[]) =>
    rows.filter((r) => r.direction === dir && (!types || types.includes(r.type))).reduce((s, r) => s + r.amount, 0);

  const revenueDebits = sum(ledger, "DEBIT", ["PURCHASE", "RENEWAL", "VOUCHER_SALE"]);
  const revenueCredits = sum(ledger, "CREDIT", ["REFUND", "REVERSAL"]);
  const funding = sum(ledger, "CREDIT", ["FUNDING"]);
  const adjustments = sum(ledger, "CREDIT", ["ADJUSTMENT"]) - sum(ledger, "DEBIT", ["ADJUSTMENT"]);

  // Funding by provider/month — Payment.provider where a payment carried it, else manual
  const fundingRows = ledger.filter((r) => r.direction === "CREDIT" && r.type === "FUNDING");
  const fundingByMonth = new Map<string, number>();
  for (const r of fundingRows) {
    const k = `${r.createdAt.getUTCFullYear()}-${String(r.createdAt.getUTCMonth() + 1).padStart(2, "0")}`;
    fundingByMonth.set(k, (fundingByMonth.get(k) ?? 0) + r.amount);
  }

  // Payment funnel per status + provider mix of successful
  const funnelMap = new Map<string, { count: number; valueNaira: number }>();
  const providerMap = new Map<string, { count: number; valueNaira: number }>();
  for (const p of payments) {
    const f = funnelMap.get(p.status) ?? { count: 0, valueNaira: 0 };
    f.count++; f.valueNaira += p.status === "SUCCESSFUL" ? p.amount / 100 : 0;
    funnelMap.set(p.status, f);
    if (p.status === "SUCCESSFUL") {
      const pr = providerMap.get(p.provider) ?? { count: 0, valueNaira: 0 };
      pr.count++; pr.valueNaira += p.amount / 100;
      providerMap.set(p.provider, pr);
    }
  }

  // Wallet liabilities + composition + zero-drift integrity (§6.5)
  const integrity = await buildFinanceIntegrity();

  // Agent wholesale reconciliation (§6.6)
  const purchaseTxns = await db.voucherTransaction.findMany({
    where: { type: "PURCHASED_BY_AGENT", createdAt: { gte: from, lte: to } },
    include: { voucher: { select: { wholesaleCost: true, status: true } }, agent: { select: { code: true, businessName: true, monthlySpendKobo: true, spendMonth: true } } },
  });
  const byAgent = new Map<string, { agent: string; transferredNaira: number; units: number; sold: number; redeemed: number; unsold: number; expired: number; recordedSpendNaira: number }>();
  for (const t of purchaseTxns) {
    const key = t.agentId!;
    const row = byAgent.get(key) ?? {
      agent: `${t.agent!.code} ${t.agent!.businessName}`, transferredNaira: 0, units: 0,
      sold: 0, redeemed: 0, unsold: 0, expired: 0,
      recordedSpendNaira: (t.agent!.spendMonth === lagosMonthKey(new Date()) ? t.agent!.monthlySpendKobo : 0) / 100,
    };
    row.units++; row.transferredNaira += t.voucher.wholesaleCost / 100;
    const st = t.voucher.status;
    if (st === "SOLD") row.sold++;
    else if (st === "REDEEMED") row.redeemed++;
    else if (st === "EXPIRED") row.expired++;
    else row.unsold++;
    byAgent.set(key, row);
  }

  // Channel sales recorded (voucher retail sold in window)
  const channelSales = await db.voucher.aggregate({
    _sum: { retailPrice: true },
    where: { status: { in: ["SOLD", "REDEEMED"] }, soldAt: { gte: from, lte: to } },
  });

  return {
    kpis: {
      walletFundingNaira: funding / 100,
      revenueRecognisedNaira: (revenueDebits - revenueCredits) / 100,
      walletLiabilitiesNaira: integrity.totalLiabilitiesNaira,
      paymentSuccessRatePct: payments.length ? +((payments.filter((p) => p.status === "SUCCESSFUL").length / payments.length) * 100).toFixed(1) : 0,
      providerSettlementNaira: [...providerMap.values()].reduce((s, v) => s + v.valueNaira, 0),
      agentWholesaleNaira: purchaseTxns.reduce((s, t) => s + t.voucher.wholesaleCost, 0) / 100,
      channelSalesRecordedNaira: (channelSales._sum.retailPrice ?? 0) / 100,
      reconciliationExceptions: integrity.exceptions.length,
    },
    revenueRecognition: [
      { type: "PURCHASE", debitNaira: sum(ledger, "DEBIT", ["PURCHASE"]) / 100, creditNaira: 0 },
      { type: "RENEWAL", debitNaira: sum(ledger, "DEBIT", ["RENEWAL"]) / 100, creditNaira: 0 },
      // §34 round 3: the VOUCHER_SALE ledger type has NO writer in v1 — portal
      // voucher sales settle as direct provider payments (not wallet debits) and
      // agent retail settles off-platform. The row stays (the schema documents
      // the type; the probe asserts the report never implies activity that
      // cannot exist), with an honest note so a ₦0.00 line is not misread as
      // "no sales this window".
      { type: "VOUCHER_SALE", debitNaira: sum(ledger, "DEBIT", ["VOUCHER_SALE"]) / 100, creditNaira: 0, note: "no wallet-debit rail in v1 — portal voucher sales settle as direct provider payments and agent retail settles off-platform (see channel sales note); this line is ₦0.00 unless the type gains a writer" },
      { type: "REFUND/REVERSAL", debitNaira: 0, creditNaira: revenueCredits / 100 },
      { type: "NET RECOGNISED", debitNaira: (revenueDebits - revenueCredits) / 100, creditNaira: 0 },
    ],
    funding: [...fundingByMonth.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, kobo]) => ({ month, naira: kobo / 100 })),
    paymentFunnel: [...funnelMap.entries()].map(([status, v]) => ({ status, ...v })).sort((a, b) => b.count - a.count),
    providerMix: [...providerMap.entries()].map(([provider, v]) => ({ provider, ...v })).sort((a, b) => b.valueNaira - a.valueNaira),
    liabilities: integrity,
    agentWholesale: [...byAgent.values()],
    channelSalesNote: "Agent voucher retail sales settle off-platform in v1 — recorded value above is the channel counterpart (report §2.2)",
  };
}

/**
 * §6.5 zero-drift proof + §6.7 exception taxonomy — also used by the nightly
 * materialisation processor (ReportSnapshot FINANCE_INTEGRITY).
 */
export async function buildFinanceIntegrity() {
  const wallets = await db.wallet.findMany({
    include: {
      account: { include: { customer: { select: { area: true } } } },
      agent: { select: { code: true } },
      ledger: { select: { direction: true, amount: true, status: true } },
    },
  });
  let total = 0;
  const drifts: { walletId: string; account: string; balanceNaira: number; ledgerSumNaira: number; driftNaira: number }[] = [];
  const composition = new Map<string, number>();
  for (const w of wallets) {
    total += w.balance;
    // Agent prepaid wallets (Stage 3 A1) reconcile under their own bucket; the
    // guarded AGENT_STOCK debits keep them on the same ledger-sum identity.
    const area = w.agent ? "Agent channel" : w.account?.customer.area ?? "Unassigned";
    composition.set(area, (composition.get(area) ?? 0) + w.balance);
    const ledgerSum = w.ledger
      .filter((l) => l.status === "COMMITTED")
      .reduce((s, l) => s + (l.direction === "CREDIT" ? l.amount : -l.amount), 0);
    if (ledgerSum !== w.balance) {
      drifts.push({
        walletId: w.id, account: w.agent ? `agent:${w.agent.code}` : w.account?.accountNumber ?? w.id,
        balanceNaira: w.balance / 100, ledgerSumNaira: ledgerSum / 100,
        driftNaira: (w.balance - ledgerSum) / 100,
      });
    }
  }

  // Exception taxonomy (§6.7)
  const exceptions: { class: string; severity: string; detail: string; evidence: string }[] = [];
  const windowMinSetting = await db.systemSetting.findUnique({ where: { key: "payment_expiry_minutes" } });
  const windowMin = windowMinSetting ? parseInt(windowMinSetting.value, 10) || 30 : 30;
  const stuckPending = await db.payment.count({
    where: { status: { in: ["INITIATED", "PENDING"] }, initiatedAt: { lt: new Date(Date.now() - windowMin * 60000) } },
  });
  if (stuckPending > 0) {
    exceptions.push({ class: "STUCK_PENDING", severity: "medium", detail: `${stuckPending} payment(s) pending beyond the ${windowMin}-minute expiry window`, evidence: "Payment.status, initiatedAt — query provider status; close as FAILED/EXPIRED" });
  }
  for (const d of drifts) {
    exceptions.push({ class: "LEDGER_DRIFT", severity: "high", detail: `Wallet ${d.account} balance ₦${d.balanceNaira} diverges from ledger replay ₦${d.ledgerSumNaira}`, evidence: "Integrity recompute of §6.5 — freeze writes, replay and adjust" });
  }
  // Duplicate funding credits for one payment reference (idempotency guard output)
  const dupFunding = await db.payment.findMany({
    where: { status: "SUCCESSFUL" },
    include: { wallet: { include: { ledger: { where: { type: "FUNDING" }, select: { reference: true } } } } },
  });
  let dupCredits = 0;
  for (const p of dupFunding) {
    const fundings = p.wallet?.ledger.filter((l) => l.reference.startsWith("PAY") || l.reference.includes(p.reference)).length ?? 0;
    if (fundings > 1) dupCredits++;
  }
  if (dupCredits > 0) {
    exceptions.push({ class: "DUPLICATE_CREDIT", severity: "high", detail: `${dupCredits} payment(s) with more than one FUNDING credit`, evidence: "WalletLedger unique-reference guard — reverse the extra credit via ADJUSTMENT" });
  }
  // Agent spend accumulator drift (BR-012). The accumulator (monthlySpendKobo)
  // counts the CURRENT month only, so the comparison must be month-bounded —
  // the lifetime transaction sum used here previously flagged every agent with
  // purchases in two different months as drifted (§34 probe finding: the
  // window mismatch would fire from the agent's second month of trading).
  // The accumulator window is the LAGOS month (fixed UTC+1) — the same key
  // agentPurchase writes into spendMonth — so the transaction window below must
  // start at the Lagos month start too, or a first-hour-of-month purchase would
  // sit inside the txn window but outside the recorded accumulator (phantom
  // AGENT_SPEND_DRIFT).
  const monthAgents = await db.agent.findMany({
    include: { voucherTxns: { where: { type: "PURCHASED_BY_AGENT", createdAt: { gte: startOfLagosMonth(new Date()) } }, include: { voucher: { select: { wholesaleCost: true } } } } },
  });
  for (const a of monthAgents) {
    const txnSum = a.voucherTxns.reduce((s, t) => s + t.voucher.wholesaleCost, 0);
    if (a.spendMonth === lagosMonthKey(new Date()) && txnSum !== a.monthlySpendKobo) {
      exceptions.push({ class: "AGENT_SPEND_DRIFT", severity: "low", detail: `Agent ${a.code} monthlySpend ₦${a.monthlySpendKobo / 100} disagrees with the current-month transaction sum ₦${txnSum / 100}`, evidence: "Agent vs VoucherTransaction (month-bounded) — recompute accumulator; audit BR-012 purchases" });
    }
  }

  return {
    totalLiabilitiesNaira: total / 100,
    walletCount: wallets.length,
    compositionByArea: [...composition.entries()].map(([area, kobo]) => ({ area, naira: kobo / 100 })).sort((a, b) => b.naira - a.naira),
    zeroDriftProof: { walletsChecked: wallets.length, driftCount: drifts.length, drifts },
    exceptions,
  };
}

