// Unit tests — app-scoped SOCIAL bundles (hotspot-only), src/lib/social-bundles.ts.
// Covers: app catalog integrity, parseAppScope hardening, normalizeAppScopeInput,
// validateSocialProduct cross-field rules, deterministic list naming, and the
// managed RouterOS ruleset shape/order (DNS/NTP → QUIC drop → SNI accepts → catch-all).
import { test, expect, describe } from "bun:test";
import {
  SOCIAL_APPS,
  SOCIAL_APP_KEYS,
  SOCIAL_CATEGORY,
  SOCIAL_LIST_PREFIX,
  parseAppScope,
  normalizeAppScopeInput,
  validateSocialProduct,
  socialListName,
  buildSocialRuleset,
  socialRuleComment,
} from "../../../src/lib/social-bundles";

describe("social app catalog", () => {
  test("every app has a label and at least one SNI host", () => {
    for (const key of SOCIAL_APP_KEYS) {
      expect(SOCIAL_APPS[key].label.length).toBeGreaterThan(0);
      expect(SOCIAL_APPS[key].hosts.length).toBeGreaterThan(0);
      for (const h of SOCIAL_APPS[key].hosts) expect(h).toMatch(/^[a-z0-9.-]+$/);
    }
  });

  test("whatsapp + tiktok are in the catalog", () => {
    expect(SOCIAL_APP_KEYS).toContain("WHATSAPP");
    expect(SOCIAL_APP_KEYS).toContain("TIKTOK");
  });
});

describe("parseAppScope", () => {
  test("parses canonical JSON, filters unknown keys, keeps catalog order", () => {
    expect(parseAppScope(JSON.stringify(["TIKTOK", "WHATSAPP", "GHOST_APP"]))).toEqual(["WHATSAPP", "TIKTOK"]);
  });
  test("hardens against garbage", () => {
    expect(parseAppScope(null)).toEqual([]);
    expect(parseAppScope(undefined)).toEqual([]);
    expect(parseAppScope("not json")).toEqual([]);
    expect(parseAppScope('{"a":1}')).toEqual([]);
    expect(parseAppScope("[{}]")).toEqual([]);
  });
});

describe("normalizeAppScopeInput", () => {
  test("uppercases, dedupes and canonically orders", () => {
    expect(normalizeAppScopeInput(["tiktok", "WHATSAPP", "whatsapp"])).toEqual(["WHATSAPP", "TIKTOK"]);
  });
  test("rejects unknown apps with a message", () => {
    expect(() => normalizeAppScopeInput(["BANKING"])).toThrow(/unknown social app/);
  });
  test("rejects non-array payloads", () => {
    expect(() => normalizeAppScopeInput("WHATSAPP")).toThrow(/array/);
  });
  test("empty/undefined -> empty list", () => {
    expect(normalizeAppScopeInput(undefined)).toEqual([]);
    expect(normalizeAppScopeInput(null)).toEqual([]);
    expect(normalizeAppScopeInput([])).toEqual([]);
  });
});

describe("validateSocialProduct — hotspot-only cross-field rules", () => {
  const scope = ["WHATSAPP", "TIKTOK"];
  test("legal social shape passes", () => {
    expect(validateSocialProduct({ category: SOCIAL_CATEGORY, appScope: scope, serviceCategories: ["HOTSPOT"] })).toBeNull();
  });
  test("social without scope is rejected", () => {
    expect(validateSocialProduct({ category: SOCIAL_CATEGORY, appScope: [], serviceCategories: ["HOTSPOT"] })).toMatch(/at least one app/);
  });
  test("social scoped to a non-hotspot customer set is rejected", () => {
    expect(validateSocialProduct({ category: SOCIAL_CATEGORY, appScope: scope, serviceCategories: ["RESIDENTIAL"] })).toMatch(/HOTSPOT/);
    expect(validateSocialProduct({ category: SOCIAL_CATEGORY, appScope: scope, serviceCategories: ["HOTSPOT", "SME"] })).toMatch(/HOTSPOT/);
    expect(validateSocialProduct({ category: SOCIAL_CATEGORY, appScope: scope, serviceCategories: [] })).toMatch(/HOTSPOT/);
  });
  test("appScope on a non-social product is rejected", () => {
    expect(validateSocialProduct({ category: "FIXED_DATA", appScope: scope, serviceCategories: [] })).toMatch(/only valid on SOCIAL/);
  });
  test("non-social without scope passes", () => {
    expect(validateSocialProduct({ category: "FIXED_DATA", appScope: [], serviceCategories: ["RESIDENTIAL"] })).toBeNull();
  });
});

describe("socialListName — deterministic naming", () => {
  test("stable regardless of input order", () => {
    const a = socialListName(["WHATSAPP", "TIKTOK"]);
    const b = socialListName(["TIKTOK", "WHATSAPP"]);
    expect(a).toBe(b);
    expect(a.startsWith(SOCIAL_LIST_PREFIX)).toBe(true);
    // 48-bit name space (12 hex) — a collision would serve one scope's ruleset
    // to another scope's subscribers, so the hash is widened past 32 bits.
    expect(a).toMatch(/^hfx-social-[0-9a-f]{12}$/);
  });
  test("48-bit space: many scopes stay distinct", () => {
    const names = new Set<string>();
    const keys = SOCIAL_APP_KEYS;
    for (const k of keys) names.add(socialListName([k]));
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) names.add(socialListName([keys[i], keys[j]]));
    }
    expect(names.size).toBe(keys.length + (keys.length * (keys.length - 1)) / 2);
  });
  test("different scopes get different lists", () => {
    expect(socialListName(["WHATSAPP"])).not.toBe(socialListName(["TIKTOK"]));
    expect(socialListName(["WHATSAPP", "TIKTOK"])).not.toBe(socialListName(["WHATSAPP"]));
  });
});

describe("buildSocialRuleset — managed RouterOS ruleset", () => {
  test("order: DNS/NTP accepts, QUIC drop, per-app SNI accepts, catch-all drop last", () => {
    const { listName, rules } = buildSocialRuleset(["WHATSAPP", "TIKTOK"]);
    expect(rules[0]).toMatchObject({ action: "accept", protocol: "udp", dstPort: "53", srcAddressList: listName });
    expect(rules[1]).toMatchObject({ action: "accept", protocol: "tcp", dstPort: "53" });
    expect(rules[2]).toMatchObject({ action: "accept", protocol: "udp", dstPort: "123" });
    expect(rules[3]).toMatchObject({ action: "drop", protocol: "udp", dstPort: "443" });
    expect(rules[rules.length - 1]).toMatchObject({ action: "drop" });
    expect(rules[rules.length - 1].protocol).toBeUndefined();
  });
  test("one SNI accept per catalog host, all anchored regexes for the scoped apps only", () => {
    const { rules } = buildSocialRuleset(["WHATSAPP"]);
    const sni = rules.filter((r) => r.tlsHost !== undefined);
    expect(sni.length).toBe(SOCIAL_APPS.WHATSAPP.hosts.length);
    for (const r of sni) {
      expect(r.action).toBe("accept");
      expect(r.protocol).toBe("tcp");
      expect(r.tlsHost).toMatch(/^\(\^\|\\\.\)/);
    }
    // no TikTok hosts leaked into a WhatsApp-only ruleset
    expect(rules.some((r) => r.tlsHost?.includes("tiktok"))).toBe(false);
  });
  test("every rule carries the managed comment bound to the list", () => {
    const { listName, rules } = buildSocialRuleset(["FACEBOOK"]);
    for (const r of rules) expect(r.comment).toBe(socialRuleComment(listName));
  });
  test("single-app ruleset rule count = 4 static + hosts + 1 catch-all", () => {
    const { rules } = buildSocialRuleset(["SNAPCHAT"]);
    expect(rules.length).toBe(4 + SOCIAL_APPS.SNAPCHAT.hosts.length + 1);
  });
  test("empty scope is refused", () => {
    expect(() => buildSocialRuleset([])).toThrow(/at least one app/);
  });
});
