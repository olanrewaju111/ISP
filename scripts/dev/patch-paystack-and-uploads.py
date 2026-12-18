#!/usr/bin/env python3
"""Mechanical patches: remove Paystack integration + allow platform-uploaded
creative image paths (/uploads/ads/...) through the URL guards.
Every replacement is asserted — a wrong-count replace aborts the run."""
import pathlib, sys

ROOT = pathlib.Path("/home/z/my-project")

def patch(rel, old, new, count=1):
    p = ROOT / rel
    s = p.read_text()
    n = s.count(old)
    if n != count:
        print(f"FAIL {rel}: expected {count} occurrence(s), found {n}")
        sys.exit(1)
    p.write_text(s.replace(old, new))
    print(f"ok   {rel} ({count} replace)")

# ---- 1. Paystack removal -----------------------------------------------------
patch("src/lib/payments/types.ts",
      "// Every real provider (Flutterwave today, Paystack/others later) implements this contract;",
      "// Every real provider (Flutterwave — the platform's sole card processor) implements this contract;")
patch("src/lib/payments/types.ts",
      "readonly code: string; // FLUTTERWAVE | PAYSTACK | BANK_TRANSFER | MOCK",
      "readonly code: string; // FLUTTERWAVE | BANK_TRANSFER | MOCK")

patch("src/lib/payments/simulated.ts",
      'export const paystackSimAdapter = new SimulatedAdapter("PAYSTACK", "Paystack (simulated)");\n',
      "")

patch("src/app/api/payments/route.ts",
      'const providerCode = String(body.provider ?? "PAYSTACK").toUpperCase();',
      'const providerCode = String(body.provider ?? "FLUTTERWAVE").toUpperCase();')

patch("src/lib/hotspot-purchase.ts",
      'return provider === "FLUTTERWAVE" || provider === "PAYSTACK" ? "LIVE" : "SIMULATED";',
      'return provider === "FLUTTERWAVE" ? "LIVE" : "SIMULATED";')

patch("src/app/api/payments/refund/route.ts",
      "// rail afterwards (real Flutterwave / Paystack; simulated providers record",
      "// rail afterwards (real Flutterwave; simulated providers record")

patch("src/components/isp/finance-view.tsx",
      'const [provider, setProvider] = useState("PAYSTACK");',
      'const [provider, setProvider] = useState("FLUTTERWAVE");')
patch("src/components/isp/finance-view.tsx",
      '                  <SelectItem value="PAYSTACK">Paystack (simulated)</SelectItem>\n',
      "")

patch(".env.example",
      "# PAYSTACK_SECRET_KEY=\n",
      "")

patch("docker-compose.yml",
      "      PAYSTACK_SECRET_KEY: ${PAYSTACK_SECRET_KEY:-}\n",
      "")

patch("mobile/customer-app/lib/screens/wallet_tab.dart",
      "              ChoiceChip(label: const Text('Paystack (simulated)'), selected: provider == 'PAYSTACK', onSelected: (_) => setState(() { provider = 'PAYSTACK'; })),\n",
      "")

# ---- 2. URL guards: allow platform-hosted /uploads/ads/ paths ---------------
patch("src/lib/ad-serving.ts", r'''/** Write-time URL validation exists (assertPublicHttpUrl) but rows written
 *  before the guard could carry javascript:/data: or arbitrary schemes —
 *  strip anything that is not a plain absolute http(s) URL so a poisoned
 *  creative can never become a browser-side fetch or an open redirect from
 *  the public portal. Shared by the captive + CUSTOMER_APP serve paths. */
export function publicHttpUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().slice(0, 512);
  return /^https?:\/\//i.test(v) ? v : null;
}''', r'''/**
 * Creative URL sanitizer shared by the captive + CUSTOMER_APP serve paths.
 * Two shapes are allowed:
 *   1. platform-hosted uploads — POST /api/ads/upload stores staff-provided
 *      images under public/uploads/ads/ with a fixed name shape; those
 *      same-origin paths are safe by construction (no external host, no
 *      third-party tracking pixels on the portal) and are REQUIRED for the
 *      "uploaded, not external URL" creative rule;
 *   2. plain absolute http(s) URLs (legacy externals) — kept rendering for
 *      rows that predate the upload rail, but nothing else passes: a row
 *      written before the guard could carry javascript:/data:/arbitrary
 *      schemes, and those must never become a browser-side fetch or an open
 *      redirect from the public portal.
 */
export function publicHttpUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().slice(0, 512);
  if (/^\/uploads\/ads\/[A-Za-z0-9._-]+$/.test(v)) return v;
  return /^https?:\/\//i.test(v) ? v : null;
}''')

patch("src/app/api/advertising/route.ts", r'''async function guardPublicUrl(raw: string, field: string): Promise<string> {
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;''', r'''async function guardPublicUrl(raw: string, field: string): Promise<string> {
  // Platform-hosted creative uploads (POST /api/ads/upload) are same-origin
  // paths under /uploads/ads/ with a fixed name shape — safe by construction
  // (no external host, no SSRF surface: there is no host to resolve). They
  // bypass the public-http check; everything else is guarded as before.
  if (/^\/uploads\/ads\/[A-Za-z0-9._-]+$/.test(raw)) return raw;
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;''')

patch("src/app/api/ads/serve/route.ts", r'''    // Sweep round 3: creativeImageUrl is fetched by every authenticated browser
    // (<img src>). Write-time validation guards new ads (assertPublicHttpUrl),
    // but rows written before the guard existed could carry javascript:/data:
    // or arbitrary schemes — strip any non-plain-http image here so a poisoned
    // creative can never become a browser-side fetch from the portal.
    const imageUrl = chosen.creativeImageUrl && /^https?:\/\//i.test(chosen.creativeImageUrl.trim())
      ? chosen.creativeImageUrl
      : null;''', r'''    // Sweep round 3 + upload rail: creativeImageUrl is fetched by every
    // authenticated browser (<img src>). Allow (a) platform-hosted uploads
    // under /uploads/ads/ (same-origin, server-written) and (b) plain http(s)
    // URLs; strip everything else (rows written before the guard could carry
    // javascript:/data: or arbitrary schemes) so a poisoned creative can never
    // become a browser-side fetch from the portal.
    const imageUrl = publicHttpUrlOrNull(chosen.creativeImageUrl);''')

print("all patches applied")
