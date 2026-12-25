import { describe, expect, test } from "bun:test";
import { requestLogMetadata } from "../../../src/lib/http-request-metadata";

describe("bounded HTTP request log metadata", () => {
  test("does not expose raw paths or query values", () => {
    const metadata = requestLogMetadata(
      "/reset/secret-token-value",
      new URLSearchParams("email=person%40example.com&nas=BASE-MWC&dst=https%3A%2F%2Fexample.test%2F"),
      "application/json; charset=utf-8",
    );
    expect(metadata).not.toHaveProperty("pathname");
    expect(metadata).not.toHaveProperty("queryValues");
    expect(metadata.pathnameLength).toBe("/reset/secret-token-value".length);
    expect(metadata.queryKeys).toEqual(["[REDACTED_KEY]", "nas", "[REDACTED_KEY]"]);
    expect(metadata.contentType).toBe("application/json");
    expect(JSON.stringify(metadata)).not.toContain("person");
    expect(JSON.stringify(metadata)).not.toContain("secret-token-value");
  });

  test("bounds query iteration and key collection", () => {
    const params = new URLSearchParams();
    for (let i = 0; i < 150; i++) params.append(`field${i}`, "attacker-controlled-value");
    const metadata = requestLogMetadata("/api/test", params, null);
    expect(metadata.queryEntriesObserved).toBe(100);
    expect(metadata.queryEntriesTruncated).toBe(true);
    expect(metadata.queryKeys).toHaveLength(50);
    expect(metadata.contentType).toBe("missing");
  });

  test("does not expose oversized paths and classifies content types", () => {
    const metadata = requestLogMetadata(`/${"x".repeat(5000)}`, new URLSearchParams(), "application/json; boundary=attacker-data");
    expect(metadata.pathnameOversized).toBe(true);
    expect(metadata.contentType).toBe("application/json");
  });

  test("redacts oversized query key names without copying them into diagnostics", () => {
    const oversizedKey = "x".repeat(10000);
    const metadata = requestLogMetadata("/api", new URLSearchParams([[oversizedKey, "secret-value"]]), null);
    expect(metadata.queryKeys).toEqual(["[REDACTED_KEY]"]);
    expect(JSON.stringify(metadata)).not.toContain(oversizedKey);
    expect(JSON.stringify(metadata)).not.toContain("secret-value");
  });

  test("bounds content-type inspection for oversized attacker-controlled headers", () => {
    const metadata = requestLogMetadata("/api", new URLSearchParams(), `application/json ${"x".repeat(10000)}`);
    expect(metadata.contentType).toBe("other");
    expect(JSON.stringify(metadata)).not.toContain("x".repeat(100));
  });

  test("redacts suspicious and malformed query key names", () => {
    const metadata = requestLogMetadata("/api", new URLSearchParams("token=abc&1234567890=value&safe-key=ok"), "application/octet-stream");
    expect(metadata.queryKeys).toEqual(["[REDACTED_KEY]", "[REDACTED_KEY]", "safe-key"]);
    expect(metadata.contentType).toBe("other");
  });
});
