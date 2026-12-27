import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "../generated/sqlite/client";

const url = process.env.PRISMA7_SQLITE_URL ?? "file:./prisma7-adapter-spike.sqlite.db";
const adapter = new PrismaLibSql({ url });
const prisma = new PrismaClient({
  adapter,
  log: [{ emit: "event", level: "query" }],
});

let queryEvents = 0;
prisma.$on("query", () => {
  queryEvents += 1;
});

try {
  const suffix = crypto.randomUUID();
  const created = await prisma.adapterProbe.create({
    data: { name: `bun-sqlite-${suffix}`, count: 2, score: 1.25, note: "created" },
  });
  const updated = await prisma.adapterProbe.update({
    where: { id: created.id },
    data: { count: { increment: 3 }, note: "updated" },
  });
  const loaded = await prisma.adapterProbe.findUniqueOrThrow({ where: { id: created.id } });

  if (updated.count !== 5 || loaded.note !== "updated" || loaded.score !== 1.25) {
    throw new Error("SQLite adapter round-trip returned unexpected values");
  }

  await prisma.adapterProbe.delete({ where: { id: created.id } });
  if (queryEvents < 4) throw new Error(`Expected query events, observed ${queryEvents}`);

  console.log(JSON.stringify({ runtime: "bun", provider: "sqlite-libsql", crud: "passed", queryEvents }));
} finally {
  await prisma.$disconnect();
}
