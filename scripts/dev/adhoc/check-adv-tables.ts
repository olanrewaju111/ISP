import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const tables = await db.$queryRawUnsafe<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Ad%' ORDER BY name");
console.log("Ad tables:", tables.map(t => t.name).join(", ") || "NONE");
const cols = await db.$queryRawUnsafe<{ name: string }[]>("SELECT name FROM PRAGMA_table_info('AdvertisingCampaign')");
console.log("Campaign cols:", cols.map(c => c.name).join(", "));
await db.$disconnect();
