// SOCIAL bundle enforcement dispatch — bridges the RADIUS accept path to the
// gateway's managed firewall rulesets. Pure state (social-bundles.ts) is kept
// separate from this db+gateway side so both stay testable.
//
// The ruleset per app-set-bound list is device state, not per-session state:
// the SAME ruleset serves every session of every social bundle with the same
// app set, so the push runs ONCE per device+list within a TTL window and
// otherwise stays silent (no EnforcementLog spam on every hotspot auth).
// Dynamic list membership itself rides the RADIUS Access-Accept
// (Mikrotik-Address-List) and RouterOS removes it when the session ends —
// nothing to tear down here. Fails open by design: a session without the
// attribute simply gets a normal (unscooped) session.
import { db } from "@/lib/db";
import { dispatchEnforcement } from "@/lib/gateway";
import { buildSocialRuleset, type SocialAppKey } from "@/lib/social-bundles";

const ENSURE_TTL_MS = 10 * 60_000; // ruleset re-check interval per device+list
const ensureCache = new Map<string, number>(); // device:list -> last confirmed push
// Concurrent auths for the same scope would each see an empty cache and race
// their own GET+POST — RouterOS would end up with DUPLICATED managed rules
// (adversarial sweep). Coalesce: everyone awaits one in-flight push.
const ensureInFlight = new Map<string, Promise<void>>();

export type SocialEnsureInput = {
  subscriptionId: string;
  /** Validated app keys of the bundle's scope (parseAppScope already applied). */
  apps: SocialAppKey[];
  /** Known bound NAS (subscriber path); resolved from the request otherwise. */
  nasDeviceId?: string | null;
  /** NAS-Identifier from the RADIUS request (voucher path). */
  nasIdentifier?: string | null;
};

/** Fire-and-forget: ensure the managed ruleset exists on the session's NAS. */
export async function ensureSocialRuleset(input: SocialEnsureInput): Promise<void> {
  const apps = input.apps;
  if (apps.length === 0) return;
  const { listName } = buildSocialRuleset(apps);

  let deviceId = input.nasDeviceId ?? null;
  if (!deviceId && input.nasIdentifier && !["", "unknown-nas"].includes(input.nasIdentifier)) {
    const dev = await db.nASDevice.findFirst({
      where: { OR: [{ code: input.nasIdentifier }, { ipAddress: input.nasIdentifier }] },
      select: { id: true },
    });
    deviceId = dev?.id ?? null;
  }

  const cacheKey = `${deviceId ?? "none"}:${listName}`;
  const last = ensureCache.get(cacheKey);
  if (last && Date.now() - last < ENSURE_TTL_MS) return; // recently confirmed in place

  const pending = ensureInFlight.get(cacheKey);
  if (pending) return pending; // another caller is pushing this ruleset right now

  const push = (async () => {
    const outcome = await dispatchEnforcement({
    subscriptionId: input.subscriptionId,
    nasDeviceId: deviceId,
    operation: "SOCIAL_SCOPE_APPLY",
    adapter: "SOCIAL_RAIL",
    detail: `SOCIAL scope ${listName} — apps: ${apps.join("+")}`,
      socialListName: listName,
      socialApps: apps,
    });
    if (outcome.status === "SUCCESS") ensureCache.set(cacheKey, Date.now());
  })();
  ensureInFlight.set(cacheKey, push);
  void push.finally(() => ensureInFlight.delete(cacheKey)).catch(() => { });
  return push;
}

/** Staff/expiry path: remove a scope ruleset from every MikroTik NAS (or one device). */
export async function removeSocialRulesetEverywhere(listName: string, onlyDeviceId?: string | null): Promise<number> {
  const devices = await db.nASDevice.findMany({
    where: onlyDeviceId ? { id: onlyDeviceId } : { vendor: "MIKROTIK", apiBaseUri: { not: null } },
    select: { id: true },
  });
  let removed = 0;
  for (const d of devices) {
    const outcome = await dispatchEnforcement({
      nasDeviceId: d.id,
      operation: "SOCIAL_SCOPE_REMOVE",
      adapter: "SOCIAL_RAIL",
      detail: `SOCIAL scope ${listName} teardown`,
      socialListName: listName,
    });
    if (outcome.status === "SUCCESS" && /removed(?: and verified)? \(\d+ rules\)/i.test(outcome.detail)) removed++;
    ensureCache.delete(`${d.id}:${listName}`);
  }
  return removed;
}
