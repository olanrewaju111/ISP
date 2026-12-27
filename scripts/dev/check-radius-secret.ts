import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const s = await db.service.findUnique({ where: { networkIdentity: "abayoj.lek1" }, select: { code: true, radiusSecret: true, status: true } });
console.log(JSON.stringify(s));
await db.$disconnect();
