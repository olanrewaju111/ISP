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

export function resolveDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DATABASE_URL?.trim();
  if (!configured && env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL is required in production; refusing to fall back to SQLite");
  }
  const value = configured || DATABASE_URL_FALLBACK;
  if (value.startsWith("file:")) {
    if (env.NODE_ENV === "production") {
      throw new Error("Production DATABASE_URL must use PostgreSQL; refusing SQLite");
    }
    return value;
  }
  if (/^postgres(?:ql)?:\/\//i.test(value)) return value;
  throw new Error("DATABASE_URL must use file:, postgres://, or postgresql://; refusing an unsupported database provider");
}

export function parseSqliteAdapterOptions(value: string): {
  url: string;
  concurrency: number;
  timeout: number;
} {
  const separator = value.indexOf("?");
  const base = separator < 0 ? value : value.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? "" : value.slice(separator + 1));

  // Prisma 6's SQLite URL options are not libSQL URL parameters. Translate
  // them to the equivalent @libsql/client controls rather than forwarding
  // unsupported query parameters to the driver.
  const concurrencyRaw = params.get("connection_limit") ?? "1";
  const timeoutSecondsRaw = params.get("socket_timeout") ?? "60";
  params.delete("connection_limit");
  params.delete("socket_timeout");

  if (!/^[1-9][0-9]*$/.test(concurrencyRaw)) {
    throw new Error("SQLite connection_limit must be a positive integer");
  }
  const concurrency = Number(concurrencyRaw);
  if (!Number.isSafeInteger(concurrency) || concurrency > 20) {
    throw new Error("SQLite connection_limit must be between 1 and 20");
  }
  if (!/^[1-9][0-9]*$/.test(timeoutSecondsRaw)) {
    throw new Error("SQLite socket_timeout must be a positive number of seconds");
  }
  const timeoutSeconds = Number(timeoutSecondsRaw);
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds > 3600) {
    throw new Error("SQLite socket_timeout must be between 1 and 3600 seconds");
  }

  const remainingQuery = params.toString();
  return {
    url: remainingQuery ? `${base}?${remainingQuery}` : base,
    concurrency,
    timeout: timeoutSeconds * 1000,
  };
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
  const url = resolveDatabaseUrl();
  const log = options.log;

  if (url.startsWith("file:")) {
    const adapter = new PrismaLibSql(parseSqliteAdapterOptions(url));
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
