// Sequence-allocation primitive (§43) — ONE numeric-suffix max, shared by every
// collision-recovering reference allocator (services HFX-S-, customers HFX-C-,
// payments PAY-, support TKT-, subscriptions HFX-SUB-, invoices INV-, agent
// payouts PAY-AG-).
//
// Why this exists (live-outage finding, §43): the previous windows fetched the
// TOP 12 rows in lexicographic `code desc` order and derived the numeric max
// from them. Two failure modes:
//   1. NON-NUMERIC SIBLING CODES STARVE THE WINDOW — fixture/legacy rows such
//      as `HFX-S-VERIFY-<hex>` (57 of 110 service rows in the lab DB) and
//      `HFX-C-HOTSPOT` sort ABOVE every numeric code ('V' > '9'), so all 12
//      window rows parseInt to NaN, lastSeq collapses to 0, and the allocator
//      walks straight back into the low collisions the §21 sweep had fixed —
//      five P2002s → REF_EXHAUSTED → the captive portal could not provision
//      any NEW device (purchase initiation and connect both 500'd).
//   2. DIGIT-WIDTH CROSSING — a zero-padded sequence crossing its pad width
//      (…9999 → …10000) hides the true max below the narrower codes in
//      lexicographic order, same starvation by a different route.
// The fix is a PREFIX-SCOPED SCAN with the numeric max computed in JS: every
// row with the prefix is fetched (codes only) and only strict all-digit
// suffixes count. Allocation is a low-frequency create-path operation and the
// scan is one indexed prefix range + ~20 bytes/row, so O(prefix-set) is an
// acceptable price for outage-proof correctness. Callers keep their own
// P2002 retry loops — this helper only replaces the max derivation.
//
// Strict digits: parseInt is lenient ("9X" → 9), so an all-digit regex guards
// the suffix — a code like `PAY-9ABC` can never poison the sequence again.

/**
 * Rows may carry the value in `code` (services, customers) or `reference`
 * (payments, subscriptions, invoices, tickets, payouts) — whatever the caller
 * selected. Anything else is treated as absent.
 */
export function maxNumericSuffix(
  rows: readonly { code?: string; reference?: string }[],
  prefix: string,
): number {
  let max = 0;
  for (const row of rows) {
    const v = row.code ?? row.reference ?? "";
    if (!v.startsWith(prefix)) continue;
    const suffix = v.slice(prefix.length);
    if (!/^[0-9]+$/.test(suffix)) continue;
    const n = parseInt(suffix, 10);
    if (n > max) max = n;
  }
  return max;
}
