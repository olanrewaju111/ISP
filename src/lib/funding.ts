// Agent wallet funding instructions (§38) — the company payee details agents
// see on the agent dashboard. Pure module (zero imports) so the demo seed,
// the unit suite and both API routes share ONE source of truth without
// pulling Prisma into the seed.
//
// Design notes:
//  - The details live in SystemSetting (category FUNDING) so finance can
//    publish and correct them without a deploy (BR-021 configurable); the
//    agent-facing endpoint reads EXACTLY the keys in FUNDING_KEYS — never a
//    category query — so a future FUNDING key cannot silently join the agent
//    payload, and no other setting can leak through it.
//  - The demo defaults are FICTIONAL, like the rest of the seed dataset. A
//    SUPER_ADMIN replaces them with the real account in Settings → FUNDING
//    (audited) before real money moves; the values below exist so the feature
//    is demonstrable out of the box in the demo environment.
//  - An empty core field means "not published": the agent endpoint reports
//    configured=false and the dashboard renders an honest contact-finance
//    empty state instead of half details.

export const FUNDING_CATEGORY = "FUNDING";

export const FUNDING_KEYS = {
  bankName: "funding_bank_name",
  accountName: "funding_account_name",
  accountNumber: "funding_account_number",
  note: "funding_account_note",
} as const;

export type FundingKey = (typeof FUNDING_KEYS)[keyof typeof FUNDING_KEYS];

/** Demo defaults — fictional, must be replaced by finance before production. */
export const FUNDING_DEMO: Record<FundingKey, string> = {
  funding_bank_name: "Wema Bank",
  funding_account_name: "Heedfx Networks Ltd",
  funding_account_number: "0123456789",
  funding_account_note:
    "Transfer the exact amount, then send your bank reference and agency code (AG-…) to myWorldConnect finance to have the funding recorded. Confirmations usually land within business hours.",
};

export type FundingSettingSpec = { key: FundingKey; label: string; maxLength: number };

/** Keys + admin-facing labels (Settings view renders the category verbatim). */
export const FUNDING_SETTING_SPECS: FundingSettingSpec[] = [
  { key: FUNDING_KEYS.bankName, label: "Funding bank name — shown on the agent dashboard", maxLength: 80 },
  { key: FUNDING_KEYS.accountName, label: "Funding account name (payee)", maxLength: 80 },
  { key: FUNDING_KEYS.accountNumber, label: "Funding account number — 10-digit NUBAN (stored digits-only)", maxLength: 10 },
  { key: FUNDING_KEYS.note, label: "Funding instructions shown to agents (free text)", maxLength: 300 },
];

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Per-key guard for the settings PATCH path (the only write path — SUPER_ADMIN
 * + settings.write). The account number is canonicalised to bare 10 digits
 * (spaces/dashes stripped) so what agents copy is always copy-safe, and every
 * field is length-bounded so a 100KB paste cannot ride into the agent payload.
 * Empty string is allowed on any key = unpublish (dashboard shows the empty
 * state) — never a silent half-detail.
 */
export function validateFundingSetting(key: string, raw: unknown): Parsed<string> {
  const spec = FUNDING_SETTING_SPECS.find((s) => s.key === key);
  if (!spec) return { ok: false, reason: `Not a funding setting key: ${key}` };
  const value = String(raw ?? "").trim();
  if (key === FUNDING_KEYS.accountNumber) {
    // Canonicalise FIRST, then bound: the 10-character cap counts DIGITS, not
    // the raw input, so "0123 456 789" (12 raw chars) canonicalises to a valid
    // NUBAN instead of tripping the length bound (unit-pinned).
    const digits = value.replace(/[\s-]/g, "");
    if (digits.length > spec.maxLength) {
      return { ok: false, reason: `${key} must be a 10-digit NUBAN (got ${digits.length} digits after stripping spaces/dashes)` };
    }
    if (digits !== "" && !/^\d{10}$/.test(digits)) {
      return { ok: false, reason: "funding_account_number must be a 10-digit NUBAN (digits only after stripping spaces/dashes)" };
    }
    return { ok: true, value: digits };
  }
  if (value.length > spec.maxLength) {
    return { ok: false, reason: `${key} must be at most ${spec.maxLength} characters (got ${value.length})` };
  }
  return { ok: true, value: value.slice(0, spec.maxLength) };
}

/** True when all three payee-identity fields are published. */
export function fundingConfigured(bankName: string, accountName: string, accountNumber: string): boolean {
  return Boolean(bankName && accountName && accountNumber);
}
