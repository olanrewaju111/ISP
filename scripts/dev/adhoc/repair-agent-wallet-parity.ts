// §33 probe repair — bring the lab's agent money data back onto the platform's
// own invariants. The production contract (agentPurchase, voucher.ts) moves
// accumulator + AGENT_STOCK wallet debit + inventory transfer in ONE
// transaction, so for every agent, over every window:
//     Σ committed AGENT_STOCK debits  ==  Σ wholesaleCost of purchase txns
//     wallet.totalSpent               ==  Σ committed debits
//     monthlySpendKobo (current month) ==  Σ wholesaleCost of this month's txns
// The lab seed created purchase transactions WITHOUT wallet settlement (units
// the agent holds but never paid for on the ledger) and drifted the
// totalSpent/spend counters. The append-only ledger is the record of record —
// so this repair does NOT rewrite history: it APPENDS compensating AGENT_STOCK
// debits through the engine itself (debitWallet → guarded update + audit row)
// and re-derives the two counters from the ledger. Every action is audited and
// printed. Idempotent: gaps of 0 write nothing.
//
// Usage: bun scripts/dev/adhoc/repair-agent-wallet-parity.ts
import { PrismaClient } from "../../../src/lib/prisma-client";
import { debitWallet } from "@/lib/wallet";
import { audit, newCorrelationId } from "@/lib/audit";

const db = new PrismaClient();

let bad = 0;
function assert(label: string, cond: unknown, detail?: string): void {
  const ok = Boolean(cond);
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "BAD "} ${label}${detail && !ok ? ` — ${detail}` : ""}`);
}

const agents = await db.agent.findMany({ orderBy: { code: "asc" } });
const monthKey = new Date().toISOString().slice(0, 7);
const monthStart = new Date(`${monthKey}-01T00:00:00.000Z`);

for (const agent of agents) {
  console.log(`\n=== ${agent.code} (${agent.businessName}) ===`);
  const wallet = await db.wallet.findUnique({ where: { agentId: agent.id } });
  if (!wallet) {
    console.log("SKIP  no wallet row — nothing to settle (agent cannot have made wallet-funded purchases)");
    continue;
  }

  const txns = await db.voucherTransaction.findMany({
    where: { agentId: agent.id, type: "PURCHASED_BY_AGENT" },
    select: { voucherId: true, createdAt: true },
  });
  const purchasesCost = txns.length
    ? (await db.voucher.aggregate({ where: { id: { in: txns.map((t) => t.voucherId) } }, _sum: { wholesaleCost: true } }))._sum.wholesaleCost ?? 0
    : 0;
  const monthCost = txns.length
    ? (await db.voucher.aggregate({
        where: { id: { in: txns.filter((t) => t.createdAt >= monthStart).map((t) => t.voucherId) } },
        _sum: { wholesaleCost: true },
      }))._sum.wholesaleCost ?? 0
    : 0;

  const committed = await db.walletLedger.findMany({ where: { walletId: wallet.id, status: "COMMITTED" } });
  const stockDebits = committed.filter((l) => l.type === "AGENT_STOCK" && l.direction === "DEBIT").reduce((s, l) => s + l.amount, 0);
  const allDebits = committed.filter((l) => l.direction === "DEBIT").reduce((s, l) => s + l.amount, 0);
  const gap = purchasesCost - stockDebits;

  console.log(`purchases: ${txns.length} txn(s), ₦${(purchasesCost / 100).toFixed(2)} | ledger AGENT_STOCK ₦${(stockDebits / 100).toFixed(2)} | gap ₦${(gap / 100).toFixed(2)}`);

  // 1. Compensating debit — through the engine, so the guarded update, ledger
  //    row and audit entry are exactly what a production settlement produces.
  if (gap > 0) {
    if (wallet.balance < gap) {
      assert(`${agent.code} wallet can absorb the compensating debit`, false, `balance ₦${(wallet.balance / 100).toFixed(2)} < gap ₦${(gap / 100).toFixed(2)} — manual funding required first`);
      continue;
    }
    const reference = `AGS-REPAIR-${agent.code}-${Date.now().toString(36).toUpperCase()}`;
    const res = await debitWallet({
      walletId: wallet.id, amount: gap, type: "AGENT_STOCK", reference,
      note: `§33 probe repair — settles ${txns.length} wholesale purchase transaction(s) recorded without wallet settlement (seed data predating the prepaid rail; production agentPurchase debits atomically)`,
      correlationId: newCorrelationId("repair"),
    });
    await audit({
      actor: null, action: "PROBE_WALLET_REPAIR", entityType: "Wallet", entityId: wallet.id, source: "probe",
      after: { agent: agent.code, compensatingDebitKobo: gap, purchasesCostKobo: purchasesCost, priorStockDebitsKobo: stockDebits, reference, balanceAfterKobo: res.balanceAfter },
    });
    console.log(`APPEND  compensating AGENT_STOCK debit ₦${(gap / 100).toFixed(2)} ref=${reference} balanceAfter=₦${(res.balanceAfter / 100).toFixed(2)}`);
  }

  // 2. Counter re-derivation from the ledger of record.
  const freshCommitted = await db.walletLedger.findMany({ where: { walletId: wallet.id, status: "COMMITTED" } });
  const freshDebits = freshCommitted.filter((l) => l.direction === "DEBIT").reduce((s, l) => s + l.amount, 0);
  if (wallet.totalSpent !== freshDebits) {
    await db.wallet.update({ where: { id: wallet.id }, data: { totalSpent: freshDebits } });
    await audit({
      actor: null, action: "PROBE_WALLET_REPAIR", entityType: "Wallet", entityId: wallet.id, source: "probe",
      before: { totalSpentKobo: wallet.totalSpent }, after: { totalSpentKobo: freshDebits, derivedFrom: "Σ committed ledger debits" },
    });
    console.log(`REPAIR  totalSpent ₦${(wallet.totalSpent / 100).toFixed(2)} → ₦${(freshDebits / 100).toFixed(2)} (ledger-derived)`);
  }

  // 3. BR-012 spend accumulator — current-month txn cost (the accumulator's
  //    contract; agentPurchase maintains it incrementally, this re-derives it).
  const effectiveSpend = agent.spendMonth === monthKey ? agent.monthlySpendKobo : 0;
  if (effectiveSpend !== monthCost) {
    await db.agent.update({
      where: { id: agent.id },
      data: { monthlySpendKobo: monthCost, spendMonth: monthKey },
    });
    await audit({
      actor: null, action: "PROBE_WALLET_REPAIR", entityType: "Agent", entityId: agent.id, source: "probe",
      before: { monthlySpendKobo: effectiveSpend, spendMonth: agent.spendMonth },
      after: { monthlySpendKobo: monthCost, spendMonth: monthKey, derivedFrom: "Σ wholesaleCost of current-month PURCHASED_BY_AGENT txns" },
    });
    console.log(`REPAIR  spend accumulator ₦${(effectiveSpend / 100).toFixed(2)} → ₦${(monthCost / 100).toFixed(2)} (${monthKey}, txn-derived)`);
  }

  // 4. Post-conditions — the identities the probe asserts must now hold.
  const post = await db.wallet.findUnique({ where: { id: wallet.id } })!;
  const postLedger = await db.walletLedger.findMany({ where: { walletId: wallet.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const postCommitted = postLedger.filter((l) => l.status === "COMMITTED");
  const replay = postCommitted.reduce((s, l) => s + (l.direction === "CREDIT" ? l.amount : -l.amount), 0);
  const head = postCommitted[postCommitted.length - 1];
  const postStock = postCommitted.filter((l) => l.type === "AGENT_STOCK").reduce((s, l) => s + l.amount, 0);
  assert(`${agent.code} balance == ledger replay (zero-drift)`, post!.balance === replay, `balance=${post!.balance} replay=${replay}`);
  assert(`${agent.code} balance == chain head`, head ? head.balanceAfter === post!.balance : post!.balance === 0);
  assert(`${agent.code} chain continuity + non-negative`, postCommitted.every((l, i) =>
    l.balanceAfter >= 0 && (i === 0 || l.balanceAfter === postCommitted[i - 1]!.balanceAfter + (l.direction === "CREDIT" ? l.amount : -l.amount))));
  assert(`${agent.code} Σ AGENT_STOCK == purchase txn cost`, postStock === purchasesCost, `ledger=${postStock} txns=${purchasesCost}`);
  assert(`${agent.code} totalSpent == Σ committed debits`, post!.totalSpent === freshDebits, `counter=${post!.totalSpent} debits=${freshDebits}`);
  const postAgent = await db.agent.findUnique({ where: { id: agent.id } })!;
  const postEffective = postAgent!.spendMonth === monthKey ? postAgent!.monthlySpendKobo : 0;
  assert(`${agent.code} accumulator == current-month txn cost`, postEffective === monthCost, `acc=${postEffective} txns=${monthCost}`);
}

console.log(`\nREPAIR ${bad === 0 ? "COMPLETE — all post-conditions hold" : `FINISHED WITH ${bad} FAILED POST-CONDITION(S)`}`);
await db.$disconnect();
process.exit(bad ? 1 : 0);
