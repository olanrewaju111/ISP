import { describe, expect, test } from "bun:test";
import { parseSqliteAdapterOptions } from "@/lib/prisma-client";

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
