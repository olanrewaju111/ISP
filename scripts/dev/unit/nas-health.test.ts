import { describe, expect, test } from "bun:test";
import { isNasHealthAuthorized, mapNasHealthLimit, nasHealthBatchOffset, nasSoftwareVersion, validateNasManagementOrigin } from "../../../src/lib/nas-health";

describe("NAS management health helpers", () => {
  test("requires a long exact cron secret and constant-time compares equal-length values", () => {
    const secret = "a".repeat(64);
    expect(isNasHealthAuthorized(secret, secret)).toBe(true);
    expect(isNasHealthAuthorized("short", "short")).toBe(false);
    expect(isNasHealthAuthorized("b".repeat(64), secret)).toBe(false);
    expect(isNasHealthAuthorized(null, secret)).toBe(false);
    expect(isNasHealthAuthorized(secret, null)).toBe(false);
  });

  test("pins management origin to the exact registered IPv4 HTTPS address", () => {
    expect(validateNasManagementOrigin("https://10.22.32.20/", "10.22.32.20")?.origin).toBe("https://10.22.32.20");
    expect(validateNasManagementOrigin("http://10.22.32.20/", "10.22.32.20")).toBeNull();
    expect(validateNasManagementOrigin("https://router.local/", "10.22.32.20")).toBeNull();
    expect(validateNasManagementOrigin("https://10.22.32.21/", "10.22.32.20")).toBeNull();
    expect(validateNasManagementOrigin("https://user:pass@10.22.32.20/", "10.22.32.20")).toBeNull();
    expect(validateNasManagementOrigin("https://10.22.32.20/rest/", "10.22.32.20")).toBeNull();
    expect(validateNasManagementOrigin("https://10.22.32.20/?token=x", "10.22.32.20")).toBeNull();
    expect(validateNasManagementOrigin("https://[2001:db8::1]/", "2001:db8::1")).toBeNull();
  });

  test("bounds concurrency and preserves NAS result ordering", async () => {
    let active = 0;
    let peak = 0;
    const result = await mapNasHealthLimit([0, 1, 2, 3, 4, 5, 6], 2, async (value) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return value * 2;
    });
    expect(peak).toBe(2);
    expect(result).toEqual([0, 2, 4, 6, 8, 10, 12]);
  });

  test("extracts RouterOS software version from object and array REST responses", () => {
    expect(nasSoftwareVersion({ version: "7.21.5" })).toBe("7.21.5");
    expect(nasSoftwareVersion([{ version: "7.21.5" }])).toBe("7.21.5");
    expect(nasSoftwareVersion([{ version: 42 }])).toBeNull();
    expect(nasSoftwareVersion(null)).toBeNull();
    expect(nasSoftwareVersion([])).toBeNull();
  });

  test("rotates bounded batches so NAS records beyond the first page are reached", () => {
    expect(nasHealthBatchOffset(500, 50, 0)).toBe(0);
    expect(nasHealthBatchOffset(500, 50, 1)).toBe(50);
    expect(nasHealthBatchOffset(500, 50, 9)).toBe(450);
    expect(nasHealthBatchOffset(500, 50, 10)).toBe(0);
    expect(nasHealthBatchOffset(75, 50, 2)).toBe(25);
    expect(nasHealthBatchOffset(20, 50, 99)).toBe(0);
  });

  test("rejects invalid worker concurrency", async () => {
    await expect(mapNasHealthLimit([1], 0, async (value) => value)).rejects.toThrow(RangeError);
  });
});