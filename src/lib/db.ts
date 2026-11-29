import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as {
  __hfxPrisma?: PrismaClient
}

// SQLite serialises writes: funnel every query through a single connection
// (connection_limit=1) and raise the socket timeout so processor runs
// (hundreds of sequential queries) never trip P1008 pool timeouts.
const DB_URL =
  process.env.DATABASE_URL ||
  "file:/home/z/my-project/db/custom.db?connection_limit=1&socket_timeout=60"

function makeClient(): PrismaClient {
  return new PrismaClient({
    datasources: { db: { url: DB_URL.includes("connection_limit") ? DB_URL : `${DB_URL}?connection_limit=1&socket_timeout=60` } },
    log: ["error", "warn"],
  })
}

export const db = globalForPrisma.__hfxPrisma ?? makeClient()

if (process.env.NODE_ENV !== "production") globalForPrisma.__hfxPrisma = db
