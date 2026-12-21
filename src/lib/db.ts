import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as {
  __hfxPrisma?: PrismaClient
}

// SQLite serialises writes. Keep its single-connection settings scoped to
// SQLite URLs; PostgreSQL must retain its own pool configuration.
const DB_URL =
  process.env.DATABASE_URL ||
  "file:/home/z/my-project/db/custom.db?connection_limit=1&socket_timeout=60"

function configureDatabaseUrl(url: string): string {
  if (!url.startsWith("file:")) return url;

  const [base, query = ""] = url.split("?", 2);
  const params = new URLSearchParams(query);

  if (!params.has("connection_limit")) params.set("connection_limit", "1");
  if (!params.has("socket_timeout")) params.set("socket_timeout", "60");

  return `${base}?${params.toString()}`;
}

function makeClient(): PrismaClient {
  return new PrismaClient({
    datasources: { db: { url: configureDatabaseUrl(DB_URL) } },
    log: ["error", "warn"],
  })
}

export const db = globalForPrisma.__hfxPrisma ?? makeClient()

if (process.env.NODE_ENV !== "production") globalForPrisma.__hfxPrisma = db
