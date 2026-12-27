import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const ag2 = await db.agent.findFirst({ where: { code: "AG-002" } });
await db.agent.update({ where: { id: ag2!.id }, data: { status: "SUSPENDED" } });
console.log("AG-002 suspended for browser check");
await db.$disconnect();
