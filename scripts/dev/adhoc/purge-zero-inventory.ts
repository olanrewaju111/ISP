// Adhoc: remove phantom agentInventory rows left by verification runs.
//
// Guards (ALL must hold, or the row is never touched):
//   - product code matches an explicitly passed verification prefix
//     (default PRD-VERIFY- / PRD-ADV-)
//   - quantitySold === 0 (no recorded sales history)
//   - the product has ZERO vouchers backing the quantity (phantom aggregate —
//     the race-verification sweeps reverted the vouchers but left the counter)
import { PrismaClient } from "../../../src/lib/prisma-client";

const db = new PrismaClient();
const prefixes = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["PRD-VERIFY-", "PRD-ADV-"];

const rows = await db.agentInventory.findMany({
  where: { quantitySold: 0 },
  include: { product: { select: { code: true } }, agent: { select: { code: true } } },
});
const matched: typeof rows = [];
for (const r of rows) {
  if (!prefixes.some((pre) => r.product.code.startsWith(pre))) continue;
  const vouchers = await db.voucher.count({ where: { productId: r.productId } });
  if (vouchers !== 0) continue;
  matched.push(r);
}

console.log(`phantom inventory rows matching [${prefixes.join(", ")}]: ${matched.length}`);
for (const r of matched) {
  await db.agentInventory.delete({ where: { id: r.id } });
  console.log(`removed ${r.agent.code} x ${r.product.code} (qty ${r.quantity}, sold 0, vouchers 0)`);
}
console.log("done");
await db.$disconnect();
