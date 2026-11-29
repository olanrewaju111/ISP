// Pure searchable-option matcher — shared by the searchable product pickers in
// src/components/isp/searchable-picker.tsx (wholesale-purchase + retail-sale
// dialogs, agent portal and staff console). Kept here so the matching rules
// are unit-testable without loading React (scripts/dev/unit/option-search.test.ts).

export type PickerOption = {
  value: string;
  /** Main line — the product name. */
  title: string;
  /** Secondary line — stock / wholesale detail shown under the title. */
  detail?: string | null;
  /** Right-aligned badge text — the naira price. */
  badge?: string | null;
  /**
   * Extra searchable text that is NOT displayed: product code, raw (unformatted)
   * naira digits so "5000" finds ₦5,000, stock counts, etc.
   */
  keywords?: string | null;
};

/**
 * Every whitespace-separated term must hit the option's visible text or
 * keywords — one matcher for "1gb", "500", a product code or part of a plan
 * name. Mirrors the §38 captive-portal plan matcher (planMatches).
 */
export function optionMatches(o: PickerOption, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const hay = [o.title, o.detail ?? "", o.badge ?? "", o.keywords ?? ""].join(" ").toLowerCase();
  return terms.every((t) => hay.includes(t));
}
