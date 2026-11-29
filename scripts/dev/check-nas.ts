import { PrismaClient } from "@prisma/client";
const db = new PrismaClient();
console.log("nasDevice delegate:", typeof (db as any).nasDevice?.findUnique);
console.log("count:", await db.nasDevice.count());
await db.$disconnect();
