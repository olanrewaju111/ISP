// Diagnostic — sequence digit-width crossing (§43 probe follow-up).
import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const svc = await db.service.findMany({ where: { code: { startsWith: "HFX-S-" } }, orderBy: { code: "desc" }, take: 5, select: { code: true } });
console.log("string-desc top5:", svc.map((s) => s.code).join(", "));
const all = await db.service.findMany({ where: { code: { startsWith: "HFX-S-" } }, select: { code: true } });
let max = 0; for (const s of all) { const n = parseInt(s.code.slice("HFX-S-".length), 10); if (!Number.isNaN(n) && n > max) max = n; }
console.log("true numeric max:", max, "| count:", all.length);
const pay = await db.payment.findMany({ where: { reference: { startsWith: "PAY-" } }, orderBy: { reference: "desc" }, take: 3, select: { reference: true } });
console.log("payment string-desc top3:", pay.map((p) => p.reference).join(", "));
await db.$disconnect();
