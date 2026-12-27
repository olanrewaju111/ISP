import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const svc = await db.service.findMany({ where: { code: { startsWith: "HFX-S-" } }, select: { code: true } });
const nonNum = svc.filter((s) => !/^[0-9]+$/.test(s.code.slice("HFX-S-".length)));
console.log("HFX-S total:", svc.length, "| non-numeric suffixes:", nonNum.length, nonNum.slice(0, 4).map((s) => s.code));
const cust = await db.customer.findMany({ where: { code: { startsWith: "HFX-C-" } }, select: { code: true } });
const nonNumC = cust.filter((s) => !/^[0-9]+$/.test(s.code.slice("HFX-C-".length)));
console.log("HFX-C total:", cust.length, "| non-numeric:", nonNumC.length, nonNumC.map((s) => s.code).slice(0, 6));
await db.$disconnect();
