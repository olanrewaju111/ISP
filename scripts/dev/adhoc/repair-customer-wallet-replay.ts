// §33 probe repair (customer side) — reconcile wallet balances to the ledger
// replay. Two failure classes are handled, in the right order:
//
// 1. A PRIOR mis-applied repair: an earlier revision of this script credited
//    the gap as an ADJUSTMENT row (WLT-RECON-*). That cannot converge — every
//    appended row shifts the replay target by its own delta, so the
//    balance↔replay gap is INVARIANT under appended rows. Such rows are
//    reversed here (append a DEBIT ADJUSTMENT; append-only, never deleted).
//
// 2. The real drift: committed ledger rows whose amounts the balance counter
//    never absorbed (concurrent TEST-* verification rows recorded stale
//    balanceAfter metadata on HFX-A-0001; the amounts landed atomically, the
//    counter is a stale materialized view). Replay of committed amounts is the
//    money truth, so the counter is re-materialized: balance := replay — an
//    audited counter correction, NOT a money movement (no phantom ledger row).
//
// Counters (totalFunded/totalSpent) are re-derived from committed ledger sums.
// Idempotent: no-ops when balance == replay. Usage:
//   bun scripts/dev/adhoc/repair-customer-wallet-replay.ts
import { PrismaClient } from "../../../src/lib/prisma-client";
import { creditWallet, debitWallet } from "@/lib/wallet";
import { audit, newCorrelationId } from "@/lib/audit";

const db = new PrismaClient();

let bad = 0;
function assert(label: string, cond: unknown, detail?: string): void {
  const ok = Boolean(cond);
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "BAD "} ${label}${detail && !ok ? ` — ${detail}` : ""}`);
}

const wallets = await db.wallet.findMany({ where: { customerAccountId: { not: null } } });
console.log(`customer wallets: ${wallets.length}`);

for (const w of wallets) {
  const committed = await db.walletLedger.findMany({ where: { walletId: w.id, status: "COMMITTED" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const replay = committed.reduce((s, l) => s + (l.direction === "CREDIT" ? l.amount : -l.amount), 0);
  if (replay === w.balance) { console.log(`clean  wallet ${w.id.slice(-8)} balance ₦${(w.balance / 100).toFixed(2)} == replay`); continue; }
  const gap = replay - w.balance; // +: counter understates; −: counter overstates
  console.log(`DRIFT  wallet ${w.id.slice(-8)}: balance ₦${(w.balance / 100).toFixed(2)} vs replay ₦${(replay / 100).toFixed(2)} → counter gap ${gap >= 0 ? "+" : ""}₦${(gap / 100).toFixed(2)}`);

  // Step 1 — reverse any prior mis-applied WLT-RECON credit/debit (rows this
  // repair family appended before the counter-correction approach).
  const priorRecon = committed.filter((l) => l.reference.startsWith("WLT-RECON-") && !l.reference.endsWith("-REV"));
  for (const row of priorRecon) {
    const revRef = `${row.reference}-REV`;
    const exists = committed.some((l) => l.reference === revRef);
    if (exists) continue;
    if (row.direction === "CREDIT") {
      await debitWallet({ walletId: w.id, amount: row.amount, type: "ADJUSTMENT", reference: revRef, note: `reversal of mis-applied reconciliation credit ${row.reference} — appending rows cannot close a balance↔replay gap; counter corrected instead`, correlationId: newCorrelationId("repair") });
    } else {
      await creditWallet({ walletId: w.id, amount: row.amount, type: "ADJUSTMENT", reference: revRef, note: `reversal of mis-applied reconciliation debit ${row.reference}`, correlationId: newCorrelationId("repair") });
    }
    await audit({ actor: null, action: "PROBE_WALLET_REPAIR", entityType: "Wallet", entityId: w.id, source: "probe", after: { reversed: row.reference, reversalReference: revRef, reason: "appended rows shift replay by their own delta — cannot converge a counter gap" } });
    console.log(`REVERSE  ${row.direction} ₦${(row.amount / 100).toFixed(2)} ${row.reference} → ${revRef}`);
  }

  // Step 2 — re-materialize the balance counter to the replay (audited
  // counter correction; the ledger of record is NOT modified).
  const after = await db.wallet.findUnique({ where: { id: w.id } })!;
  const freshCommitted = await db.walletLedger.findMany({ where: { walletId: w.id, status: "COMMITTED" } });
  const freshReplay = freshCommitted.reduce((s, l) => s + (l.direction === "CREDIT" ? l.amount : -l.amount), 0);
  if (after.balance !== freshReplay) {
    if (freshReplay < 0) {
      assert(`${w.id.slice(-8)} replay non-negative`, false, `replay ₦${(freshReplay / 100).toFixed(2)} — manual review required`);
      continue;
    }
    await db.wallet.update({ where: { id: w.id }, data: { balance: freshReplay } });
    await audit({
      actor: null, action: "PROBE_WALLET_REPAIR", entityType: "Wallet", entityId: w.id, source: "probe",
      before: { balanceKobo: after.balance, replayKobo: freshReplay, counterGapKobo: freshReplay - after.balance },
      after: { balanceKobo: freshReplay, method: "counter re-materialization — committed ledger amounts are authoritative; no ledger row written" },
    });
    console.log(`RESYNC   balance ₦${(after.balance / 100).toFixed(2)} → ₦${(freshReplay / 100).toFixed(2)} (counter re-materialization, audited)`);
  }

  // Step 3 — counters ledger-derived.
  const fundCredits = freshCommitted.filter((l) => l.type === "FUNDING" || l.type === "AGENT_FUNDING").reduce((s, l) => s + l.amount, 0);
  const debits = freshCommitted.filter((l) => l.direction === "DEBIT").reduce((s, l) => s + l.amount, 0);
  const fixes: Record<string, number> = {};
  if (after.totalFunded !== fundCredits) fixes.totalFunded = fundCredits;
  if (after.totalSpent !== debits) fixes.totalSpent = debits;
  if (Object.keys(fixes).length) {
    await db.wallet.update({ where: { id: w.id }, data: fixes });
    await audit({
      actor: null, action: "PROBE_WALLET_REPAIR", entityType: "Wallet", entityId: w.id, source: "probe",
      before: { totalFundedKobo: after.totalFunded, totalSpentKobo: after.totalSpent },
      after: { ...fixes, derivedFrom: "committed ledger sums" },
    });
    console.log(`REPAIR   counters ledger-derived: ${JSON.stringify(fixes)}`);
  }
}

// Post-conditions: zero drift across every wallet in the platform.
const { buildFinanceIntegrity } = await import("@/lib/reports/finance");
const integ = await buildFinanceIntegrity();
assert("finance integrity: zero ledger drift across ALL wallets", integ.zeroDriftProof.driftCount === 0,
  JSON.stringify(integ.zeroDriftProof.drifts));

console.log(`\nREPAIR ${bad === 0 ? "COMPLETE — all post-conditions hold" : `FINISHED WITH ${bad} FAILED POST-CONDITION(S)`}`);
await db.$disconnect();
process.exit(bad ? 1 : 0);
