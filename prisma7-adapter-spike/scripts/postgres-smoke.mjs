import { randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/postgres/client";

const { Pool } = pg;
const connectionString = process.env.PRISMA7_POSTGRES_URL;
if (!connectionString) throw new Error("PRISMA7_POSTGRES_URL is required");

const pool = new Pool({
  connectionString,
  max: 2,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 5_000,
  maxLifetimeSeconds: 60,
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({
  adapter,
  log: [{ emit: "event", level: "query" }],
});

let queryEvents = 0;
prisma.$on("query", () => {
  queryEvents += 1;
});

try {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "AdapterProbe" (
      "id" TEXT PRIMARY KEY,
      "name" TEXT NOT NULL,
      "count" INTEGER NOT NULL DEFAULT 0,
      "score" DOUBLE PRECISION NOT NULL,
      "note" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "AdapterProbe_name_idx" ON "AdapterProbe"("name")');

  const suffix = randomUUID();
  const created = await prisma.adapterProbe.create({
    data: { name: `node-postgres-${suffix}`, count: 2, score: 1.25, note: "created" },
  });
  const updated = await prisma.adapterProbe.update({
    where: { id: created.id },
    data: { count: { increment: 3 }, note: "updated" },
  });
  const loaded = await prisma.adapterProbe.findUniqueOrThrow({ where: { id: created.id } });

  if (updated.count !== 5 || loaded.note !== "updated" || loaded.score !== 1.25) {
    throw new Error("PostgreSQL adapter round-trip returned unexpected values");
  }

  await prisma.adapterProbe.delete({ where: { id: created.id } });
  if (queryEvents < 6) throw new Error(`Expected query events, observed ${queryEvents}`);

  console.log(JSON.stringify({
    runtime: "node22",
    provider: "postgres-pg",
    crud: "passed",
    queryEvents,
    pool: { max: pool.options.max, connectionTimeoutMillis: pool.options.connectionTimeoutMillis, idleTimeoutMillis: pool.options.idleTimeoutMillis },
  }));
} finally {
  await prisma.$disconnect();
  await pool.end();
}
