// Unit tests — searchable product picker matcher (src/lib/option-search.ts).
// The §39 searchable pickers replaced the unsearchable <Select> dropdowns in
// the wholesale-purchase and retail-sale dialogs (agent portal + staff
// console). The matcher is the contract: every whitespace-separated term must
// hit the option's title / detail / badge / keywords, mirroring the §38
// captive-portal plan matcher (planMatches). The keywords channel also carries
// raw naira digits so "5000" finds ₦5,000, and the product code even though it
// is not displayed as the row title.
import { test, expect, describe } from "bun:test";
import { optionMatches, type PickerOption } from "../../../src/lib/option-search";

const opt = (over: Partial<PickerOption> = {}): PickerOption => ({
  value: "p1",
  title: "Weekly Surf 15GB",
  detail: "12 in stock",
  badge: "₦5,000",
  keywords: "PRD-WEEK-15 5000 12",
  ...over,
});

describe("optionMatches", () => {
  test("empty / whitespace query matches everything", () => {
    expect(optionMatches(opt(), "")).toBe(true);
    expect(optionMatches(opt(), "   ")).toBe(true);
  });

  test("single term hits title, detail, badge or keywords", () => {
    expect(optionMatches(opt(), "weekly")).toBe(true);      // title
    expect(optionMatches(opt(), "stock")).toBe(true);       // detail
    expect(optionMatches(opt(), "₦5,000")).toBe(true);      // badge
    expect(optionMatches(opt(), "PRD-WEEK-15")).toBe(true); // keywords (code)
  });

  test("raw digits match a formatted naira badge via keywords", () => {
    expect(optionMatches(opt(), "5000")).toBe(true);  // keyword carries the raw digits
    expect(optionMatches(opt(), "15")).toBe(true);    // title digits
    expect(optionMatches(opt(), "12")).toBe(true);    // stock count
  });

  test("every term must hit — AND semantics (mirrors §38 planMatches)", () => {
    expect(optionMatches(opt(), "weekly 15")).toBe(true);
    expect(optionMatches(opt(), "weekly 5000")).toBe(true);
    expect(optionMatches(opt(), "weekly monthly")).toBe(false);
  });

  test("matching is case-insensitive and trims the query", () => {
    expect(optionMatches(opt(), "  WEEKLY  ")).toBe(true);
    expect(optionMatches(opt(), "Weekly SURF")).toBe(true);
  });

  test("no false positives from partial-digit noise", () => {
    expect(optionMatches(opt(), "999")).toBe(false);
    expect(optionMatches(opt(), "yearly")).toBe(false);
  });

  test("options without optional fields still work", () => {
    const bare: PickerOption = { value: "x", title: "Day Pass 24h" };
    expect(optionMatches(bare, "day")).toBe(true);
    expect(optionMatches(bare, "stock")).toBe(false);
  });
});
