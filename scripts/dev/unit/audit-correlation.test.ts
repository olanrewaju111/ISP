import { describe, expect, it } from "bun:test";
import { newCorrelationId } from "../../../src/lib/audit";

describe("correlation IDs", () => {
  it("uses a UUID-backed value that remains unique within a process", () => {
    const first = newCorrelationId("radius");
    const second = newCorrelationId("radius");
    expect(first).toMatch(/^radius-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(second).not.toBe(first);
  });

  it("keeps caller prefixes and bounds the value for correlation columns and headers", () => {
    const value = newCorrelationId("processor");
    expect(value.startsWith("processor-")).toBe(true);
    expect(value.length).toBeLessThan(128);
  });
});
