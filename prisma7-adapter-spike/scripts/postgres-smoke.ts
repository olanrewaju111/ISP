import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/postgres/client";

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
  if (queryEvents < 4) throw new Error(`Expected query events, observed ${queryEvents}`);

  console.log(JSON.stringify({
    runtime: "node22",
    provider: "postgres-pg",
    crud: "passed",
    queryEvents,
    pool: {
      max: pool.options.max,
      connectionTimeoutMillis: pool.options.connectionTimeoutMillis,
      idleTimeoutMillis: pool.options.idleTimeoutMillis,
    },
  }));
} finally {
  await prisma.$disconnect();
  await pool.end();
}
