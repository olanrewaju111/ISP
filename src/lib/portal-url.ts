// Pure URL helpers for the captive-portal CLIENT page. hotspot.ts imports the
// database, so a client component must never pull from it — this module keeps
// the portal-page guards dependency-free (and unit-testable).
/**
 * Client-side mirror of the server's safeDst: the "start browsing" fallback
 * used to navigate to the RAW ?dst= query value, so a crafted portal link
 * (?dst=javascript:…) executed once the victim connected and tapped the
 * button (sweep round 3, DOM-based open redirect/XSS). Only absolute http(s)
 * URLs pass — never javascript:, data:, or protocol-relative forms.
 */
export function safeBrowsingTarget(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().slice(0, 512);
  if (!/^https?:\/\//i.test(v)) return null;
  return v;
}
