// One-shot fixture repair (2026-11-19).
//
// Incident: verify-adversarial.ts AX-34/AX-35 neutralisation decremented the shared
// fixture wallet by ledger-row sums that included LEDGER-ONLY fixture rows (FUND-,
// legacy REF-) which never moved the balance — draining 160_000 kobo per run and,
// after enough runs, driving the wallet to -40_000 kobo. The negative entry balance
// then made the next verify-implemented-rules.ts run crash: its reconciliation debit
// (200_000 kobo) exceeded the balance and was refused by the FR-WAL-007 guard.
//
// Forensics (wallet cmwjwn9xm018nsk6j2v1xd7t3):
//   18:19:05  mwmg3nm0 run ends net-0 at 920_000  <- last provably clean baseline
//   18:26-18:28  two runs start/end at 120_000    -> -800_000 ledger-less poisoning
//   18:55:42  mwmher4h run starts at -40_000, credits +200_000, crashes on debit
//   now       balance 160_000, baseline must be restored to 920_000
//
// The repair uses the platform's own creditWallet API (guarded, append-only ledger)
// with an explicit TEST-REPAIR reference so the correction itself is auditable.
import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const { creditWallet } = await import("../../../src/lib/wallet");

const TARGET = 920_000; // last-known-good baseline (18:19:05Z run, net-0)
const ACTOR = "verify-suite";

// 1) main fixture wallet (same discovery the suites use)
const acct = await db.customerAccount.findFirst({ include: { customer: true, wallet: true } });
if (!acct?.wallet) throw new Error("no fixture account/wallet");
const w = acct.wallet;
console.log(`fixture wallet ${w.id} balance=${w.balance} target=${TARGET}`);

// 2) sanity scan: any other negative wallets?
const negs = await db.wallet.findMany({ where: { balance: { lt: 0 } } });
for (const n of negs) console.log(`NEGATIVE wallet ${n.id} balance=${n.balance}`);
if (negs.length > 0 && !negs.some((n) => n.id === w.id)) {
  console.log("unexpected negative wallets above — review before proceeding");
}

if (w.balance === TARGET) {
  console.log("already at baseline — nothing to do");
} else if (w.balance < TARGET) {
  const amount = TARGET - w.balance;
  const r = await creditWallet({
    walletId: w.id, amount, type: "ADJUSTMENT",
    reference: `TEST-REPAIR-${Date.now().toString(36)}`,
    note: "fixture repair: restore baseline after adversarial-suite neutralisation drained ledger-only-fixture deltas (see verify-adversarial.ts AX-34/35 history)",
    actor: ACTOR,
  });
  console.log(`credited ${amount} kobo -> balanceAfter=${r.balanceAfter}`);
} else {
  console.log(`balance ${w.balance} above baseline ${TARGET} — leaving as-is (rules suite reconciles drift either way)`);
}

const after = await db.wallet.findUnique({ where: { id: w.id } });
console.log(`final balance=${after?.balance} (expect ${Math.max(w.balance, TARGET)})`);
await db.$disconnect();
