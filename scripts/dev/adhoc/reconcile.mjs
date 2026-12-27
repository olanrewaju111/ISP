import { PrismaClient } from "../../../src/lib/prisma-client.ts";
const db = new PrismaClient();
const ag = await db.agent.findFirst({ where: { code: "AG-001" } });
const groups = await db.voucher.groupBy({
  by: ["productId", "status"],
  _count: true,
  where: { ownerAgentId: ag.id },
});
const products = await db.product.findMany({ select: { id: true, code: true } });
const pmap = Object.fromEntries(products.map(p => [p.id, p.code]));
console.log("AG-001 actual vouchers by product/status:");
for (const g of groups) console.log(" ", pmap[g.productId], g.status, g._count);
const inv = await db.agentInventory.findMany({ where: { agentId: ag.id }, include: { product: { select: { code: true } } } });
console.log("AG-001 AgentInventory rows:");
for (const i of inv) console.log(" ", i.product.code, "quantity", i.quantity, "quantitySold", i.quantitySold);
await db.$disconnect();
