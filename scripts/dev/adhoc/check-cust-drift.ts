import { PrismaClient } from "../../../src/lib/prisma-client";
import { buildFinanceIntegrity } from "@/lib/reports/finance";
const db = new PrismaClient();
const integ = await buildFinanceIntegrity();
console.log("wallets:", integ.walletCount, "drifts:", integ.zeroDriftProof.driftCount);
for (const d of integ.zeroDriftProof.drifts) console.log("  DRIFT", JSON.stringify(d));
console.log("exceptions:", integ.exceptions.map(e => e.class).join(", ") || "none");
await db.$disconnect();
