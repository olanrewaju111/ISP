import { PrismaClient } from "../../src/lib/prisma-client";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
console.log("resolved:", req.resolve("../../src/lib/prisma-client.ts"));
const anyDb = new PrismaClient() as any;
const keys = Object.keys(anyDb).filter(k => /nas|service|payment/i.test(k));
console.log("delegates:", keys);
console.log("version:", (anyDb as any)._clientVersion ?? "n/a");
await anyDb.$disconnect();
