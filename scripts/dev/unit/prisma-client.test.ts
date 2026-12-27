import { describe, expect, test } from "bun:test";
import { parseSqliteAdapterOptions, resolveDatabaseUrl } from "@/lib/prisma-client";

describe("Prisma 7 database URL policy", () => {
  test("refuses an implicit SQLite fallback in production", () => {
    expect(() => resolveDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "" })).toThrow(
      "DATABASE_URL is required in production",
    );
    expect(() => resolveDatabaseUrl({ NODE_ENV: "production" })).toThrow(
      "DATABASE_URL is required in production",
    );
  });

  test("retains the local SQLite fallback outside production", () => {
    expect(resolveDatabaseUrl({ NODE_ENV: "development" })).toBe(
      "file:/home/z/my-project/db/custom.db?connection_limit=1&socket_timeout=60",
    );
  });

  test("accepts explicitly configured PostgreSQL and SQLite URLs", () => {
    expect(resolveDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "postgresql://db/app" })).toBe(
      "postgresql://db/app",
    );
    expect(() => resolveDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "file:/tmp/test.db" })).toThrow(
      "Production DATABASE_URL must use PostgreSQL",
    );
  });
});

describe("Prisma 7 SQLite URL adapter translation", () => {
  test("maps Prisma 6 connection_limit and socket_timeout to libSQL options", () => {
    expect(
      parseSqliteAdapterOptions("file:./local.db?connection_limit=1&socket_timeout=60"),
    ).toEqual({
      url: "file:./local.db",
      concurrency: 1,
      timeout: 60_000,
    });
  });

  test("preserves supported non-Prisma URL parameters", () => {
    expect(
      parseSqliteAdapterOptions("file:./local.db?cache=shared&connection_limit=2&socket_timeout=15"),
    ).toEqual({
      url: "file:./local.db?cache=shared",
      concurrency: 2,
      timeout: 15_000,
    });
  });

  test("fails closed on malformed or excessive connection limits", () => {
    for (const value of [
      "file:./local.db?connection_limit=0",
      "file:./local.db?connection_limit=-1",
      "file:./local.db?connection_limit=21",
      "file:./local.db?connection_limit=not-a-number",
    ]) {
      expect(() => parseSqliteAdapterOptions(value)).toThrow();
    }
  });

  test("fails closed on invalid or excessive SQLite busy timeouts", () => {
    for (const value of [
      "file:./local.db?socket_timeout=0",
      "file:./local.db?socket_timeout=-1",
      "file:./local.db?socket_timeout=3601",
      "file:./local.db?socket_timeout=invalid",
    ]) {
      expect(() => parseSqliteAdapterOptions(value)).toThrow();
    }
  });
});
