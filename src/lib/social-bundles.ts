// App-scoped SOCIAL bundles — hotspot-customer-only plans whose allowance is
// honoured for a chosen set of apps (WhatsApp, TikTok, Instagram…).
//
// Design (this module is PURE — no db, no env — so every rule is unit-testable):
//   • Catalog: SOCIAL_APPS maps an app key to its TLS SNI host patterns.
//   • Validation: a SOCIAL product MUST carry a non-empty appScope subset and
//     MUST be restricted to HOTSPOT customers only; appScope on a non-SOCIAL
//     product is rejected. Enforced at the products API, re-checked here.
//   • Enforcement shape (RouterOS 7, best-effort by nature — apps share CDNs,
//     TLS SNI can be hidden by ECH, and only IPv4 /ip/firewall/filter rules are
//     installed): the RADIUS Access-Accept for a social session carries ONE
//     Mikrotik-Address-List attribute whose list name is derived from the
//     bundle's app set (hfx-social-<hash>), and the NAS holds a managed,
//     forward-chain-head ruleset: DNS/NTP accepted, QUIC dropped (forces the
//     TLS fallback so tls-host can see SNI), per-app tls-host accepts, and
//     everything else dropped. IPv6 is NOT constrained by this ruleset; before
//     selling a SOCIAL bundle as exclusive access, operators must disable IPv6
//     on that subscriber path or deploy and verify equivalent IPv6 firewall
//     policy. A session without the attribute is untouched — the feature fails
//     open to a normal session, never to a hostage customer. Dynamic list
//     membership is added on auth and removed by RouterOS when the session ends.
// The module is dependency-free (no node imports) so the app catalog is also
// importable from client components (product editor, captive portal).

export const SOCIAL_CATEGORY = "SOCIAL";

/** Address-list name prefix on the NAS; the suffix binds the ruleset to one app set. */
export const SOCIAL_LIST_PREFIX = "hfx-social-";

/** Firewall rule comment tag — every managed rule carries it so ensure/remove stay idempotent. */
export const socialRuleComment = (listName: string) => `hfx-social:${listName}`;

export type SocialAppKey =
  | "WHATSAPP" | "TELEGRAM" | "INSTAGRAM" | "FACEBOOK"
  | "X" | "TIKTOK" | "SNAPCHAT" | "YOUTUBE";

/** App catalog: TLS SNI host patterns per app (suffix domains; compiled to anchored regexes). */
export const SOCIAL_APPS: Record<SocialAppKey, { label: string; hosts: string[] }> = {
  WHATSAPP:  { label: "WhatsApp",  hosts: ["whatsapp.com", "whatsapp.net", "wa.me", "whatsapp-cdn.com"] },
  TELEGRAM:  { label: "Telegram",  hosts: ["telegram.org", "t.me", "telegram.me", "cdn-telegram.org"] },
  INSTAGRAM: { label: "Instagram", hosts: ["instagram.com", "cdninstagram.com", "instagr.am", "ig.me"] },
  FACEBOOK:  { label: "Facebook",  hosts: ["facebook.com", "fbcdn.net", "fb.com", "fb.me", "facebook.net"] },
  X:         { label: "X (Twitter)", hosts: ["x.com", "twimg.com", "twitter.com", "t.co"] },
  TIKTOK:    { label: "TikTok",    hosts: ["tiktok.com", "tiktokcdn.com", "tiktokv.com", "tiktokcdn-i.com"] },
  SNAPCHAT:  { label: "Snapchat",  hosts: ["snapchat.com", "sc-cdn.net", "snap-kit.com"] },
  YOUTUBE:   { label: "YouTube",   hosts: ["youtube.com", "youtu.be", "googlevideo.com", "ytimg.com", "youtubei.googleapis.com"] },
};

export const SOCIAL_APP_KEYS = Object.keys(SOCIAL_APPS) as SocialAppKey[];

/** The hotspot walk-in account (HFX-C-HOTSPOT, provisioned by ensureWalkinProvision)
 *  is typed COMMUNITY in the customer table but IS the hotspot population —
 *  social-bundle eligibility accepts it by code. Kept here (pure module) so
 *  subscription.ts can use it without importing the hotspot/voucher graph. */
export const HOTSPOT_WALKIN_CUSTOMER_CODE = "HFX-C-HOTSPOT";

/** Parse the at-rest JSON into a clean, known-keyed, ordered app list. */
export function parseAppScope(json: string | null | undefined): SocialAppKey[] {
  if (!json) return [];
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const upper = raw.map((x) => String(x).trim().toUpperCase());
  return SOCIAL_APP_KEYS.filter((k) => upper.includes(k));
}

/** Coerce an API payload into a validated app list; throws a message on garbage. */
export function normalizeAppScopeInput(v: unknown): SocialAppKey[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error("appScope must be an array of app keys");
  const out: SocialAppKey[] = [];
  for (const item of v) {
    const key = String(item).trim().toUpperCase() as SocialAppKey;
    if (!key) continue;
    if (!SOCIAL_APP_KEYS.includes(key)) {
      throw new Error(`unknown social app "${String(item).slice(0, 30)}" — allowed: ${SOCIAL_APP_KEYS.join(", ")}`);
    }
    if (!out.includes(key)) out.push(key);
  }
  return SOCIAL_APP_KEYS.filter((k) => out.includes(k)); // canonical order
}

/**
 * Cross-field validation for the SOCIAL category. Returns an error message or
 * null when the combination is legal. serviceCategories MUST be exactly
 * ["HOTSPOT"] — social bundles are a hotspot-customer product by decision.
 */
export function validateSocialProduct(input: {
  category: string;
  appScope: SocialAppKey[];
  serviceCategories: string[];
}): string | null {
  const { category, appScope, serviceCategories } = input;
  if (category !== SOCIAL_CATEGORY) {
    if (appScope.length > 0) return "appScope is only valid on SOCIAL bundles";
    return null;
  }
  if (appScope.length === 0) return "a SOCIAL bundle must list at least one app in appScope";
  if (serviceCategories.length !== 1 || serviceCategories[0] !== "HOTSPOT") {
    return "a SOCIAL bundle is a hotspot-customer product — customer categories must be exactly HOTSPOT";
  }
  return null;
}

/** Deterministic RouterOS address-list name for one app set (stable across restarts).
 *  48 bits (two decorrelated FNV-1a passes) — the hash only disambiguates list
 *  NAMES on the NAS and carries no security property, but a collision would
 *  serve one scope's ruleset to a DIFFERENT scope's subscribers (adversarial
 *  sweep), so the space is widened far past any realistic catalogue size. */
export function socialListName(appScope: SocialAppKey[]): string {
  const canonical = [...appScope].sort().join(",");
  const fnv = (seed: number, text: string): number => {
    let h = seed;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  };
  const hi = fnv(0x811c9dc5, canonical);
  const lo = fnv(0xdeadbeef, canonical + "|social-v2") & 0xffff;
  return SOCIAL_LIST_PREFIX + hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(4, "0");
}

/** Anchored SNI regex for one host — matches the apex and any subdomain. */
function sniRegex(host: string): string {
  return `(^|\\.)${host.replace(/\./g, "\\.")}$`;
}

export type SocialFirewallRule = {
  chain: "forward";
  action: "accept" | "drop";
  srcAddressList: string;
  protocol?: "tcp" | "udp";
  dstPort?: string;
  tlsHost?: string;
  comment: string;
};

/**
 * The managed RouterOS firewall ruleset for one app set. Rule order matters:
 *   1-3. DNS + NTP keep the phone usable;
 *   4.   QUIC (UDP 443) is dropped — SNI matching only sees TCP TLS, so QUIC
 *        would bypass scoping; browsers/apps fall back to TCP when QUIC fails;
 *   5.   per-app tls-host accepts (HTTPS only — documented best-effort);
 *   6.   catch-all drop closes the list.
 */
export function buildSocialRuleset(appScope: SocialAppKey[]): { listName: string; rules: SocialFirewallRule[] } {
  const scope = SOCIAL_APP_KEYS.filter((k) => appScope.includes(k));
  if (scope.length === 0) throw new Error("social ruleset requires at least one app");
  const listName = socialListName(scope);
  const comment = socialRuleComment(listName);
  const rules: SocialFirewallRule[] = [
    { chain: "forward", action: "accept", srcAddressList: listName, protocol: "udp", dstPort: "53", comment },
    { chain: "forward", action: "accept", srcAddressList: listName, protocol: "tcp", dstPort: "53", comment },
    { chain: "forward", action: "accept", srcAddressList: listName, protocol: "udp", dstPort: "123", comment },
    { chain: "forward", action: "drop", srcAddressList: listName, protocol: "udp", dstPort: "443", comment },
  ];
  for (const key of scope) {
    for (const host of SOCIAL_APPS[key].hosts) {
      rules.push({ chain: "forward", action: "accept", srcAddressList: listName, protocol: "tcp", tlsHost: sniRegex(host), comment });
    }
  }
  rules.push({ chain: "forward", action: "drop", srcAddressList: listName, comment });
  return { listName, rules };
}
