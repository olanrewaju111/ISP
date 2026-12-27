import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const codes = ["PRD-ADV-RACE-mwmmmjv5", "PRD-ADV-RACE-mwmmmulz"];
for (const code of codes) {
  const p = await db.product.findUnique({ where: { code } });
  if (!p) { console.log(code, "— gone"); continue; }
  const [vouchers, subs, batches, versions, inv] = await Promise.all([
    db.voucher.count({ where: { productId: p.id } }),
    db.subscription.count({ where: { productId: p.id } }),
    db.voucherBatch.count({ where: { productId: p.id } }),
    db.productVersion.count({ where: { productId: p.id } }),
    db.agentInventory.findMany({ where: { productId: p.id }, include: { agent: { select: { code: true } } } }),
  ]);
  console.log(code, JSON.stringify({ vouchers, subs, batches, versions, inv: inv.map((i) => ({ agent: i.agent.code, qty: i.quantity, sold: i.quantitySold })) }));
}
await db.$disconnect();
