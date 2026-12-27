import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient as SqlitePrismaClient } from "../generated/prisma/sqlite/client";
import { PrismaClient as PostgresPrismaClient } from "../generated/prisma/postgres/client";

// The PostgreSQL-generated client is the canonical compile-time contract. The
// SQLite schema is model-equivalent and is selected only for file: URLs.
export * from "../generated/prisma/postgres/client";

type PostgresClient = InstanceType<typeof PostgresPrismaClient>;
type ClientOptions = Omit<
  NonNullable<ConstructorParameters<typeof PostgresPrismaClient>[0]>,
  "adapter"
>;

const DATABASE_URL_FALLBACK =
  "file:/home/z/my-project/db/custom.db?connection_limit=1&socket_timeout=60";

function databaseUrl(): string {
  const value = process.env.DATABASE_URL?.trim() || DATABASE_URL_FALLBACK;
  if (value.startsWith("file:")) return configureSqliteUrl(value);
  if (/^postgres(?:ql)?:\/\//i.test(value)) return value;
  throw new Error("DATABASE_URL must use file:, postgres://, or postgresql://; refusing an unsupported database provider");
}

function configureSqliteUrl(value: string): string {
  const separator = value.indexOf("?");
  const base = separator < 0 ? value : value.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? "" : value.slice(separator + 1));
  if (!params.has("connection_limit")) params.set("connection_limit", "1");
  if (!params.has("socket_timeout")) params.set("socket_timeout", "60");
  return `${base}?${params.toString()}`;
}

function postgresPoolOptions() {
  const raw = process.env.HFX_DATABASE_POOL_MAX ?? "10";
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error("HFX_DATABASE_POOL_MAX must be an integer between 1 and 50");
  }
  const max = Number(raw);
  if (!Number.isSafeInteger(max) || max > 50) {
    throw new Error("HFX_DATABASE_POOL_MAX must be an integer between 1 and 50");
  }
  return {
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
  };
}

export function createPrismaClient(options: ClientOptions = {}): PostgresClient {
  const url = databaseUrl();
  const log = options.log;

  if (url.startsWith("file:")) {
    const adapter = new PrismaLibSql({ url });
    return new SqlitePrismaClient({ adapter, ...(log ? { log } : {}) }) as unknown as PostgresClient;
  }

  const adapter = new PrismaPg({
    connectionString: url,
    ...postgresPoolOptions(),
  });
  return new PostgresPrismaClient({ adapter, ...(log ? { log } : {}) });
}

// Compatibility constructor for scripts and tools. The constructor returns
// the provider-specific generated client while sharing one URL/adapter policy.
type PrismaClientConstructor = {
  new(options?: ClientOptions): PostgresClient;
};
export const PrismaClient = function (
  this: unknown,
  options?: ClientOptions,
): PostgresClient {
  return createPrismaClient(options);
} as unknown as PrismaClientConstructor;
