import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const svc = await db.service.findUnique({ where: { networkIdentity: "ekodigital.yab2" }, select: { status: true } });
console.log("suspended demo service status:", svc?.status);
await db.$disconnect();
