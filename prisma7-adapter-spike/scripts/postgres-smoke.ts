import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../generated/postgres/client";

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

async function createViaNestedService(tx: Prisma.TransactionClient, name: string) {
  return tx.adapterProbe.create({
    data: { name, count: 1, score: 2.5, note: "nested-service" },
  });
}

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

  const rollbackName = `rollback-${suffix}`;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.adapterProbe.create({
        data: { name: rollbackName, count: 1, score: 3.5, note: "must-rollback" },
      });
      await createViaNestedService(tx, `${rollbackName}-nested`);
      throw new Error("intentional-rollback-probe");
    });
    throw new Error("Expected transaction rollback probe to throw");
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "intentional-rollback-probe") throw error;
  }

  const rolledBack = await prisma.adapterProbe.findMany({
    where: { name: { startsWith: rollbackName } },
  });
  if (rolledBack.length !== 0) {
    throw new Error("PostgreSQL transaction did not roll back parent and nested-service writes");
  }

  // Exercise concurrent interactive transactions with a deliberately small
  // pool. Atomic increments must not be lost under transaction contention.
  const concurrencyRow = await prisma.adapterProbe.create({
    data: { name: `concurrency-${suffix}`, count: 0, score: 1, note: "concurrency-probe" },
  });
  try {
    await Promise.all(Array.from({ length: 8 }, () =>
      prisma.$transaction((tx) => tx.adapterProbe.update({
        where: { id: concurrencyRow.id },
        data: { count: { increment: 1 } },
      })),
    ));
    const concurrencyResult = await prisma.adapterProbe.findUniqueOrThrow({ where: { id: concurrencyRow.id } });
    if (concurrencyResult.count !== 8) {
      throw new Error(`PostgreSQL concurrent transactions lost updates: expected 8, got ${concurrencyResult.count}`);
    }
  } finally {
    await prisma.adapterProbe.deleteMany({ where: { id: concurrencyRow.id } });
  }

  if (queryEvents < 15) throw new Error(`Expected query events including concurrency probe, observed ${queryEvents}`);

  console.log(JSON.stringify({
    runtime: "node22",
    provider: "postgres-pg",
    crud: "passed",
    rollback: "passed",
    transactionClientReuse: "passed",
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
