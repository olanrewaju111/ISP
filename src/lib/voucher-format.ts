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

/**
 * Keep the caret attached to the same normalized character when separators
 * are inserted or removed. This prevents mid-string edits jumping to the end
 * and leaves the caret before an auto-inserted trailing separator.
 */
export function formatVoucherCodeInputWithCaret(
  value: string,
  selectionStart: number | null,
): { value: string; caret: number } {
  const formatted = formatVoucherCodeInput(value);
  const rawCaret = Math.max(0, Math.min(selectionStart ?? value.length, value.length));
  const normalizedBeforeCaret = value.slice(0, rawCaret).toUpperCase().replace(/[^A-Z0-9]/g, "").length;
  const charactersBeforeCaret = Math.min(normalizedBeforeCaret, 16);

  const separatorsBeforeCaret = (value.slice(0, rawCaret).match(/-/g) ?? []).length;
  let caret = 0;
  let seenCharacters = 0;
  let seenSeparators = 0;
  while (caret < formatted.length) {
    if (formatted[caret] === "-") {
      if (seenSeparators >= separatorsBeforeCaret && seenCharacters >= charactersBeforeCaret) break;
      seenSeparators++;
    } else {
      if (seenCharacters >= charactersBeforeCaret) break;
      seenCharacters++;
    }
    caret++;
  }
  return { value: formatted, caret };
}
