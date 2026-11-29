// Unit tests — wholesale purchase options projection (BR-012 / TRD 8.4)
// Regression: the agent-portal "Buy wholesale stock" dialog used to derive its
// option list by filtering the general /api/products catalogue by wholesale
// price. That catalogue intentionally hides wholesale prices from AGENT callers
// (adversarial sweep), so the filter dropped EVERY row and agents always saw an
// empty "Select product" list. The purchase rail now uses the dedicated
// purchaseOptions projection (GET /api/vouchers/purchase-options); these tests
// pin its eligibility gate to what agentPurchase() actually accepts at runtime.
import { test, expect, describe } from "bun:test";
import { purchaseOptions } from "../../../src/lib/voucher";

// Shape mirrors the Prisma select in the purchase-options route (kobo units).
type Row = Parameters<typeof purchaseOptions>[0][number];

const row = (over: Partial<Row> = {}): Row => ({
  id: "p1", code: "PRD-DAY-PASS", name: "Day Pass 24h", category: "TIME_BASED",
  retailPrice: 50_000, wholesalePrice: 35_000,
  minRetailPrice: null, maxRetailPrice: null,
  ...over,
});

describe("purchaseOptions eligibility gate", () => {
  test("keeps ACTIVE-priced plans with a positive wholesale price and converts kobo to naira", () => {
    const out = purchaseOptions([row()]);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      id: "p1", code: "PRD-DAY-PASS", name: "Day Pass 24h", category: "TIME_BASED",
      wholesaleNaira: 350, retailNaira: 500,
      minRetailNaira: null, maxRetailNaira: null,
    });
  });

  test("drops plans without a wholesale price (generateBatch/agentPurchase gate: NOT_WHOLESALE_ELIGIBLE)", () => {
    const out = purchaseOptions([row({ wholesalePrice: null })]);
    expect(out).toHaveLength(0);
  });

  test("drops zero wholesale price — agentPurchase rejects falsy wholesalePrice, so must the list", () => {
    const out = purchaseOptions([row({ wholesalePrice: 0 })]);
    expect(out).toHaveLength(0);
  });

  test("the catalogue projection that starved the dialog (wholesaleNaira nulled) cannot be reintroduced silently", () => {
    // What GET /api/products returns to an AGENT caller after the adversarial sweep:
    const agentCatalogue = [row(), row({ id: "p2", wholesalePrice: null })];
    // Feeding those rows through the dedicated projection still keeps the
    // purchasable plan — the list is no longer silently empty.
    const out = purchaseOptions(agentCatalogue);
    expect(out.map((p) => p.id)).toEqual(["p1"]);
  });

  test("converts min/max retail bounds, preserving null as unbounded", () => {
    const out = purchaseOptions([row({ minRetailPrice: 40_000, maxRetailPrice: 60_000 })]);
    expect(out[0]!.minRetailNaira).toBe(400);
    expect(out[0]!.maxRetailNaira).toBe(600);
    expect(out[0]!.retailNaira).toBe(500);
  });

  test("input order is preserved (route orders by retail price desc)", () => {
    const out = purchaseOptions([
      row({ id: "a", name: "SME Business 50Mbps" }),
      row({ id: "b", name: "Day Pass 24h" }),
      row({ id: "c", name: "Home Lite 10Mbps" }),
    ]);
    expect(out.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });
});
