const STORAGE_KEY = "mwc.portal.funding-intent.v1";

type FundingIntent = { fingerprint: string; key: string };

export function readPortalFundingIntent(fingerprint: string): FundingIntent | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FundingIntent>;
    if (
      parsed.fingerprint !== fingerprint ||
      typeof parsed.key !== "string" ||
      !/^[A-Za-z0-9._~-]{16,128}$/.test(parsed.key)
    ) return null;
    return { fingerprint, key: parsed.key };
  } catch {
    return null;
  }
}

export function writePortalFundingIntent(intent: FundingIntent): void {
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(intent)); } catch { /* storage may be disabled */ }
}

export function clearPortalFundingIntent(): void {
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* storage may be disabled */ }
}

const STAFF_STORAGE_KEY = "mwc.staff.funding-intent.v1";

export function readStaffFundingIntent(fingerprint: string): FundingIntent | null {
  try {
    const raw = sessionStorage.getItem(STAFF_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FundingIntent>;
    if (
      parsed.fingerprint !== fingerprint ||
      typeof parsed.key !== "string" ||
      !/^[A-Za-z0-9._~-]{16,128}$/.test(parsed.key)
    ) return null;
    return { fingerprint, key: parsed.key };
  } catch {
    return null;
  }
}

export function writeStaffFundingIntent(intent: FundingIntent): void {
  try { sessionStorage.setItem(STAFF_STORAGE_KEY, JSON.stringify(intent)); } catch { /* storage may be disabled */ }
}

export function clearStaffFundingIntent(): void {
  try { sessionStorage.removeItem(STAFF_STORAGE_KEY); } catch { /* storage may be disabled */ }
}
