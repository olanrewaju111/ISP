/**
 * Format voucher input as HFXV-XXXX-XXXX-XXXX while the user types.
 * Pasted spaces/separators are ignored; letters are uppercased and the
 * generated voucher payload is capped at 12 characters after the HFXV prefix.
 */
export function formatVoucherCodeInput(value: string): string {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
  if (!compact) return "";

  const prefix = compact.slice(0, 4);
  const payload = compact.slice(4);
  if (compact.length <= 4) return prefix === "HFXV" ? "HFXV-" : prefix;

  const groups = [prefix];
  for (let i = 0; i < payload.length; i += 4) {
    groups.push(payload.slice(i, i + 4));
  }
  const formatted = groups.join("-");
  return payload.length < 12 && payload.length % 4 === 0 ? formatted + "-" : formatted;
}
