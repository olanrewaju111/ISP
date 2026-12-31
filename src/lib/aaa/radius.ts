import { isIP } from "node:net";
// RADIUS REST service core — FR-RAD-001..014, TAD §10.
// Consumed by /api/aaa/radius/authorize and /api/aaa/radius/accounting, which are in
// turn called by the FreeRADIUS rlm_rest module (see infra/freeradius/).
//
// Auth model (TAD §10.2): the platform owns authoritative subscriber state; FreeRADIUS
// forwards PAP credentials here. Accept returns control.Cleartext-Password so the
// pap module performs the final comparison locally — the platform never returns
// "accept any password".
// Authorisation (TAD §10.3): Session-Timeout, Idle-Timeout, Acct-Interim-Interval
// (BR-021, default 300s), bandwidth attributes (WISPr + Mikrotik), FUP post-threshold
// speed (BR-029/032) — attributes validated against the lab NAS in the acceptance run.
// Accounting (TAD §10.4/10.5): START/INTERIM/STOP, 32-bit counter + gigaword handling
// (FR-RAD-011), duplicate tolerance and out-of-order detection (FR-RAD-008/009) via
// the shared processAccountingEvent() path used by the console simulation.
import { db } from "@/lib/db";
import { ensureSocialRuleset } from "@/lib/social-enforcement";
import { SOCIAL_CATEGORY, buildSocialRuleset, parseAppScope, type SocialAppKey } from "@/lib/social-bundles";
import { audit, newCorrelationId } from "@/lib/audit";
import { timingSafeEqual } from "node:crypto";
import { MAX_ACCOUNTING_COUNTER_MB, processAccountingEvent } from "@/lib/network";
import { activeRolloverMb, remainingMb } from "@/lib/rollover";
import { decryptReconnectSecret, reconnectSecretMatches } from "@/lib/hotspot-credentials";
import { selectActiveEntitlement } from "@/lib/subscription-entitlement";
import { fingerprintLogValue, logEvent } from "@/lib/observability";

// ---------------------------------------------------------------------------
// Shared-secret authentication for the REST endpoints (SRS §9: protect APIs)
// ---------------------------------------------------------------------------

export function verifyRadiusSecret(headerValue: string | null | undefined): boolean {
  const expected = (process.env.RADIUS_REST_SECRET ?? "").trim();
  if (!expected || !headerValue) return false;
  const a = Buffer.from(headerValue.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Lightweight in-memory rate limiter (SRS §9: APIs implement rate limiting).
const hits = new Map<string, { count: number; resetAt: number }>();
export function rateLimit(key: string, limit = 240, windowMs = 60_000): boolean {
  const now = Date.now();
  // Bound the map: keys embed caller-supplied NAS identifiers, so without eviction an
  // attacker-controlled flood grows the map without limit (L5 sweep finding).
  if (hits.size > 5000) {
    for (const [k, rec] of hits) {
      if (rec.resetAt < now) hits.delete(k);
    }
    if (hits.size > 5000) {
      // Still oversized (live flood): drop the oldest records regardless of window.
      let excess = hits.size - 5000;
      for (const k of hits.keys()) {
        if (excess-- <= 0) break;
        hits.delete(k);
      }
    }
  }
  const rec = hits.get(key);
  if (!rec || rec.resetAt < now) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  rec.count += 1;
  return rec.count <= limit;
}

/**
 * Shared-secret brute-force gate (adversarial sweep): invalid-secret attempts
 * previously hit verifyRadiusSecret unthrottled, and XFF rotation defeated the
 * per-IP buckets. FAILED attempts accumulate per caller IP AND in a global
 * bucket — secret guessing is bounded no matter how the caller rotates
 * forwarding headers. Only failures consume budget; legitimate NAS traffic is
 * never throttled by this gate.
 */
export function radiusSecretGate(ip: string): { allowed: boolean } {
  const now = Date.now();
  const perIp = hits.get(`radius-secfail:${ip}`);
  if (perIp && perIp.resetAt > now && perIp.count > 10) return { allowed: false };
  const glob = hits.get("radius-secfail:__global__");
  if (glob && glob.resetAt > now && glob.count > 60) return { allowed: false };
  return { allowed: true };
}

/** Record a failed shared-secret attempt (never counts valid traffic). */
export function noteRadiusSecretFailure(ip: string): void {
  rateLimit(`radius-secfail:${ip}`, Number.MAX_SAFE_INTEGER, 60_000);
  rateLimit("radius-secfail:__global__", Number.MAX_SAFE_INTEGER, 60_000);
}

// ---------------------------------------------------------------------------
// Authorisation decision (FR-RAD-002/003)
// ---------------------------------------------------------------------------

export type RadiusAuthorizeRequest = {
  userName: string;
  password?: string;
  authMethod?: "PAP" | "CHAP";
  nasIdentifier: string;
  /** Source IP observed by FreeRADIUS from the UDP packet, not NAS-IP-Address. */
  radiusSourceIp?: string;
  calledStationId?: string;
  callingStationId?: string; // subscriber CPE MAC — hotspot flows AND the BR-043 PPPoE device binding
  correlationId?: string;
};

export type RadiusAuthorizeDecision = {
  accept: boolean;
  reason?: string;
  serviceId?: string;
  subscriptionId?: string;
  /** Reply attributes FreeRADIUS puts into Access-Accept (rlm_rest copies these). */
  reply?: Record<string, string | number>;
  /** Control attributes — Cleartext-Password lets the pap module do the final check. */
  control?: Record<string, string | number>;
  /** SOCIAL bundle scope riding this accept — the caller dispatches the NAS ruleset. */
  social?: { listName: string; apps: SocialAppKey[]; nasDeviceId: string | null };
};

function macKey(v: string): string {
  return v.replace(/[:.\-\s]/g, "").toUpperCase();
}

/** Length-safe constant-time string comparison. */
function timingSafeStrEq(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

async function findServiceByUser(userName: string) {
  const exact = await db.service.findUnique({
    where: { networkIdentity: userName },
    include: { nasDevice: { select: { code: true, interimIntervalSec: true } }, account: { include: { customer: { select: { status: true } } } } },
  });
  if (exact) return exact;
  // MAC identity fallback: hotspot MAC auth may differ in separators/case
  if (/^[0-9a-f]{2}([:.\-]?[0-9a-f]{2}){5}$/i.test(userName)) {
    const services = await db.service.findMany({
      where: { networkIdentity: { contains: macKey(userName).slice(0, 2) } },
      include: { nasDevice: { select: { code: true, interimIntervalSec: true } }, account: { include: { customer: { select: { status: true } } } } },
    });
    return services.find((s) => macKey(s.networkIdentity) === macKey(userName)) ?? null;
  }
  return null;
}

function activeSubscriptionOf(subs: { id: string; status: string; activationTime: Date | null; expiryTime: Date | null; graceUntilAt?: Date | null }[]) {
  return selectActiveEntitlement(subs);
}

// ---------------------------------------------------------------------------
// BR-043 — PPPoE one-device rule (RouterOS only-one style)
// ---------------------------------------------------------------------------

/** Canonical MAC form AA:BB:CC:DD:EE:FF from any NAS dialect, or null. */
function canonicalMac(raw: string): string | null {
  const hex = macKey(raw);
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  return hex.match(/.{2}/g)!.join(":");
}

/** BR-016 voucher device proof: both sides must be canonical MACs and equal. */
export function voucherRadiusDeviceMatches(boundIdentity: string | null | undefined, callingStationId: string | null | undefined): boolean {
  const bound = canonicalMac(boundIdentity ?? "");
  const presented = canonicalMac(callingStationId ?? "");
  return Boolean(bound && presented && bound === presented);
}

export type PppoeDeviceVerdict = "BIND" | "MATCH" | "MISMATCH" | "UNBINDABLE";

/**
 * BR-043 pure device decision for PPPoE subscriber credentials. The presented
 * Calling-Station-Id (the CPE router MAC a RouterOS NAS always sends on PPPoE)
 * is compared against the device the credentials first came up on:
 *   BIND       — credentials never bound a device and a MAC-shaped CSID is
 *                presented: first fully-accepted use binds.
 *   MATCH      — same device (separator/case dialects collapse).
 *   MISMATCH   — different device: rejected on the wire, audited.
 *   UNBINDABLE — no MAC-shaped CSID (attribute omitted or junk). Tolerated
 *                without rebinding — same doctrine as the BR-016 voucher
 *                backstop: a NAS that omits the attribute cannot be bound.
 */
export function pppoeDeviceVerdict(
  boundIdentity: string | null | undefined,
  callingStationId: string | null | undefined,
): PppoeDeviceVerdict {
  const csid = canonicalMac(callingStationId ?? "");
  if (!csid) return "UNBINDABLE";
  const bound = (boundIdentity ?? "").trim();
  if (!bound) return "BIND";
  return canonicalMac(bound) === csid ? "MATCH" : "MISMATCH";
}

/**
 * Freshness window for the only-one session guard: a RadiusSession counts as
 * alive while it has reported within 2 × interim interval (bounded below by
 * 10 minutes — BR-021 default 300 s pacing → 600 s). Beyond the window the
 * row is a silent-drop zombie (power cut, lost Stop, NAS reboot) and is
 * reaped: only-one must never lock a customer out of a dead session forever.
 */
export function pppoeFreshnessWindowSec(nasInterimSec: number | null | undefined): number {
  const interim = nasInterimSec && nasInterimSec > 0 ? nasInterimSec : 300;
  return Math.max(600, interim * 2);
}

export type PppoeSessionLike = { id: string; startedAt: Date; lastUpdateAt: Date | null };

/**
 * Split a service's ACTIVE RadiusSession rows into fresh (still alive) and
 * stale (reapable). Freshness baseline is lastUpdateAt (kept current by
 * INTERIM/STOP), falling back to startedAt for sessions that have not
 * reported their first interim yet.
 */
export function splitFreshSessions<T extends PppoeSessionLike>(rows: T[], now: Date, windowSec: number): { fresh: T[]; stale: T[] } {
  const fresh: T[] = [];
  const stale: T[] = [];
  for (const row of rows) {
    const last = row.lastUpdateAt ?? row.startedAt;
    if ((now.getTime() - last.getTime()) / 1000 <= windowSec) fresh.push(row);
    else stale.push(row);
  }
  return { fresh, stale };
}

export async function authorizeRadius(req: RadiusAuthorizeRequest): Promise<RadiusAuthorizeDecision> {
  if (!req.userName) return { accept: false, reason: "EMPTY_USER_NAME" };
  // Production never authenticates from an unknown/unregistered NAS. The
  // development-only unknown-nas compatibility path keeps isolated simulator
  // tests working without weakening deployed AAA.
  const requestingNas = req.nasIdentifier
    ? await db.nASDevice.findUnique({ where: { code: req.nasIdentifier }, select: { id: true, status: true, ipAddress: true } })
    : null;
  if ((!requestingNas || requestingNas.status !== "ONLINE") && process.env.NODE_ENV !== "test") {
    return { accept: false, reason: requestingNas ? "NAS_NOT_ONLINE" : "UNKNOWN_NAS" };
  }
  if (requestingNas && !radiusSourceMatches(requestingNas.ipAddress, req.radiusSourceIp, process.env.NODE_ENV !== "test")) {
    return { accept: false, reason: "NAS_SOURCE_IP_MISMATCH" };
  }
  if (requestingNas) {
    // A verified RADIUS packet proves the NAS is reachable even when the
    // subscriber is rejected later for credentials or entitlement reasons.
    await db.nASDevice.updateMany({
      where: { id: requestingNas.id },
      data: { lastSeenAt: new Date() },
    }).catch((error) => logEvent("warn", "nas", "nas.last_seen_update_failed", {
      source: "RADIUS_AUTH",
      nasFingerprint: req.nasIdentifier ? fingerprintLogValue(req.nasIdentifier) : null,
      correlationId: req.correlationId ?? null,
      errorName: error instanceof Error ? error.name : "UnknownError",
    }));
  }

  // --- Revocable hotspot reconnect credential path -------------------------
  // HFXD identities are random, device/NAS/subscription-bound credentials
  // issued after an eligible HotSpot entitlement or verified account recovery.
  // Never fall through to subscriber lookup when an HFXD-shaped identity is
  // unknown or revoked.
  if (req.userName.startsWith("HFXD-")) {
    const credential = await db.hotspotReconnectCredential.findUnique({ where: { username: req.userName } });
    const now = new Date();
    if (!credential || credential.revokedAt || credential.expiresAt <= now) {
      return { accept: false, reason: "HOTSPOT_CREDENTIAL_INACTIVE" };
    }
    if (!voucherRadiusDeviceMatches(credential.deviceMac, req.callingStationId)) {
      return { accept: false, reason: "HOTSPOT_CREDENTIAL_DEVICE_MISMATCH" };
    }
    if (!credential.nasDeviceId) return { accept: false, reason: "HOTSPOT_CREDENTIAL_NAS_UNBOUND" };
    const nas = await db.nASDevice.findUnique({ where: { id: credential.nasDeviceId }, select: { code: true, status: true, ipAddress: true } });
    if (!nas || nas.status !== "ONLINE" || !timingSafeStrEq(req.nasIdentifier, nas.code) || !radiusSourceMatches(nas.ipAddress, req.radiusSourceIp, process.env.NODE_ENV !== "test")) {
      return { accept: false, reason: "HOTSPOT_CREDENTIAL_NAS_MISMATCH" };
    }
    const sub = await db.subscription.findUnique({
      where: { id: credential.subscriptionId },
      include: { service: true, account: { include: { customer: { select: { status: true } } } } },
    });
    if (!sub || sub.status !== "ACTIVE" || (sub.expiryTime && sub.expiryTime <= now) ||
        sub.serviceId !== credential.serviceId || sub.service.type !== "HOTSPOT" ||
        sub.service.status !== "ACTIVE" || sub.service.nasDeviceId !== credential.nasDeviceId ||
        sub.account.status !== "ACTIVE" || sub.account.customer.status !== "ACTIVE" ||
        !voucherRadiusDeviceMatches(sub.service.networkIdentity, credential.deviceMac)) {
      return { accept: false, reason: "HOTSPOT_CREDENTIAL_SUBSCRIPTION_INACTIVE" };
    }

    let cleartext: string;
    try {
      cleartext = decryptReconnectSecret(credential.secretCiphertext, { username: credential.username, subscriptionId: credential.subscriptionId });
      if (!reconnectSecretMatches(cleartext, credential.secretDigest)) return { accept: false, reason: "HOTSPOT_CREDENTIAL_SECRET_INTEGRITY" };
    } catch {
      return { accept: false, reason: "HOTSPOT_CREDENTIAL_KEY_UNAVAILABLE" };
    }
    if (req.authMethod !== "CHAP" && (!req.password || !reconnectSecretMatches(req.password, credential.secretDigest))) {
      return { accept: false, reason: "BAD_PASSWORD" };
    }

    const attrs = await buildAuthorizationAttributes(sub.id, true);
    if (!attrs.accept) return { accept: false, reason: attrs.reason };
    const touched = await db.hotspotReconnectCredential.updateMany({
      where: { id: credential.id, revokedAt: null, expiresAt: { gt: now } },
      data: { lastUsedAt: now },
    });
    if (touched.count !== 1) return { accept: false, reason: "HOTSPOT_CREDENTIAL_REVOKED" };
    if (attrs.social) {
      void ensureSocialRuleset({ subscriptionId: sub.id, apps: attrs.social.apps, nasDeviceId: attrs.social.nasDeviceId, nasIdentifier: req.nasIdentifier }).catch(() => { /* enforcement is data, never breaks auth */ });
    }
    return {
      accept: true,
      serviceId: sub.serviceId,
      subscriptionId: sub.id,
      reply: attrs.reply,
      control: { "Cleartext-Password": cleartext },
      social: attrs.social,
    };
  }

  // --- Voucher credential path (FR-RAD-002: subscribers AND vouchers) ---
  const voucher = await db.voucher.findUnique({
    where: { code: req.userName },
    include: { subscription: { include: {
    service: { select: { networkIdentity: true, nasDeviceId: true, type: true, status: true, nasDevice: { select: { code: true, status: true } } } },
    account: { select: { status: true, customer: { select: { status: true } } } },
  } } },
  });
  if (voucher) {
    const now = new Date();
    if (voucher.status !== "REDEEMED") return { accept: false, reason: "VOUCHER_NOT_REDEEMED" };
    if (voucher.expiresAt && voucher.expiresAt <= now) return { accept: false, reason: "VOUCHER_EXPIRED" };
    if (!voucher.subscription || voucher.subscription.status !== "ACTIVE" ||
        voucher.subscription.account.status !== "ACTIVE" ||
        voucher.subscription.account.customer.status !== "ACTIVE") {
      return { accept: false, reason: "VOUCHER_NOT_REDEEMED" };
    }
    // The presented password MUST equal the code — the previous guard let an EMPTY
    // password through and still returned control.Cleartext-Password (the code itself),
    // so any client holding the REST shared secret could mint an accept-with-secret
    // for any redeemed voucher (L5 sweep finding).
    if (
      req.authMethod !== "CHAP" &&
      (!req.password || !timingSafeStrEq(req.password, voucher.code))
    ) {
      return { accept: false, reason: "BAD_PASSWORD" };
    }
    // BR-016 wire enforcement is fail-closed: a redeemed voucher must present
    // the same canonical MAC that was bound at first activation. Missing,
    // malformed, IP-only and PORTAL-* identities are not proof of possession.
    // NAS deployments must forward Calling-Station-Id; configure that before
    // enabling voucher service. This closes the bypass where omission of CSID
    // or a lab PORTAL-* identity silently skipped the device check.
    const voucherService = voucher.subscription.service;
    const boundNas = voucherService?.nasDevice;
    if (!voucherService?.nasDeviceId || !boundNas || boundNas.status !== "ONLINE" ||
        voucherService.type !== "HOTSPOT" || voucherService.status !== "ACTIVE" ||
        !req.nasIdentifier || !timingSafeStrEq(req.nasIdentifier, boundNas.code)) {
      return { accept: false, reason: "VOUCHER_NAS_MISMATCH" };
    }
    const boundIdentity = voucherService.networkIdentity ?? "";
    if (!voucherRadiusDeviceMatches(boundIdentity, req.callingStationId)) {
      return { accept: false, reason: "VOUCHER_DEVICE_MISMATCH" };
    }
    // Hotspot voucher rail: SOCIAL bundle scopes ride the accept (the scope is
    // a hotspot-walk-in product feature; the subscriber path only allows it
    // for HOTSPOT-type services below).
    const attrs = await buildAuthorizationAttributes(voucher.subscription.id, true);
    if (!attrs.accept) return { accept: false, reason: attrs.reason };
    if (attrs.social) {
      void ensureSocialRuleset({ subscriptionId: voucher.subscription.id, apps: attrs.social.apps, nasDeviceId: attrs.social.nasDeviceId, nasIdentifier: req.nasIdentifier }).catch(() => { /* enforcement is data (BR-037), never breaks auth */ });
    }
    return {
      accept: true,
      serviceId: voucher.subscription.serviceId,
      subscriptionId: voucher.subscription.id,
      reply: attrs.reply,
      control: { "Cleartext-Password": voucher.code },
      social: attrs.social,
    };
  }

  // --- Subscriber credential path ---
  const service = await findServiceByUser(req.userName);
  if (!service) return { accept: false, reason: "UNKNOWN_USER" };
  // NAS-scope binding (adversarial sweep): when the service is provisioned onto a
  // specific NAS, credentials replayed from a DIFFERENT (known) NAS are rejected —
  // harvested credentials cannot roam the whole POP estate. Requests that carry
  // no resolvable NAS identifier ("unknown-nas"/unregistered) are logged but not
  // refused, keeping the lab acceptance flows intact.
  const boundNasCode = service.nasDevice?.code ?? null;
  if (
    boundNasCode &&
    req.nasIdentifier &&
    req.nasIdentifier !== "unknown-nas" &&
    !timingSafeStrEq(req.nasIdentifier, boundNasCode)
  ) {
    await audit({
      actor: null,
      action: "RADIUS_AUTH_REJECT",
      entityType: "Service",
      entityId: service.id,
      after: { reason: "NAS_MISMATCH", nas: req.nasIdentifier.slice(0, 60), boundNas: boundNasCode },
      source: "radius_rest",
      correlationId: req.correlationId ?? newCorrelationId("rad"),
    }).catch(() => undefined);
    return { accept: false, reason: "NAS_MISMATCH" };
  }
  if (service.status !== "ACTIVE") return { accept: false, reason: `SERVICE_${service.status}` };
  if (service.account.customer.status !== "ACTIVE") return { accept: false, reason: `CUSTOMER_${service.account.customer.status}` };

  // FR-RAD-002: validate credentials — pap compares against Cleartext-Password we return.
  if (!service.radiusSecret) return { accept: false, reason: "NO_RADIUS_SECRET_PROVISIONED" };
  if (
    req.authMethod !== "CHAP" &&
    (!req.password || !timingSafeStrEq(req.password, service.radiusSecret))
  ) {
    await audit({
      actor: null,
      action: "RADIUS_AUTH_REJECT",
      entityType: "Service",
      entityId: service.id,
      after: { reason: "BAD_PASSWORD", nas: req.nasIdentifier },
      source: "radius_rest",
      correlationId: req.correlationId ?? newCorrelationId("rad"),
    }).catch(() => undefined);
    return { accept: false, reason: "BAD_PASSWORD" };
  }

  const subs = await db.subscription.findMany({ where: { serviceId: service.id } });
  const pick = activeSubscriptionOf(subs);
  const sub = pick.sub;
  if (!sub) {
    return { accept: false, reason: subs.length ? "NO_ACTIVE_SUBSCRIPTION" : "NO_SUBSCRIPTION" };
  }

  // --- BR-043: one-device rule on PPPoE subscriber credentials ---------------
  // Same principle as the BR-016 voucher binding, RouterOS only-one style: a
  // PPPoE username/password works only from the CPE that first brought it up,
  // and only one live session per credential. Checked AFTER the password gate
  // so a credential thief without the password sees BAD_PASSWORD (and cannot
  // probe binding state), and the binding write happens only after every
  // other gate — a failed auth never poisons the binding.
  let pppoeBindDevice: string | null = null;
  if (service.type === "PPPOE") {
    const verdict = pppoeDeviceVerdict(service.boundDeviceIdentity, req.callingStationId);
    if (verdict === "MISMATCH") {
      await audit({
        actor: null,
        action: "PPPOE_DEVICE_MISMATCH",
        entityType: "Service",
        entityId: service.id,
        after: {
          boundDevice: service.boundDeviceIdentity ?? "",
          attemptedDevice: canonicalMac(req.callingStationId ?? "") ?? "",
          nas: req.nasIdentifier.slice(0, 60),
        },
        source: "radius_rest",
        correlationId: req.correlationId ?? newCorrelationId("rad"),
      }).catch(() => undefined);
      return { accept: false, reason: "PPPOE_DEVICE_MISMATCH" };
    }
    if (verdict === "BIND") pppoeBindDevice = canonicalMac(req.callingStationId ?? "");

    // RouterOS only-one style concurrency guard: while a session on these
    // credentials is demonstrably alive (reported within the freshness
    // window), the same credentials may not open a session on a DIFFERENT
    // known NAS — credential roaming between POPs stops here. Same-NAS
    // re-auths stay allowed (the NAS that owns the wire is authoritative for
    // its own sessions; RouterOS enforces only-one per box itself), and
    // unresolvable NAS identifiers are logged but not refused — same
    // tolerance doctrine as the NAS-scope binding above. Stale rows (lost
    // Stop) are reaped so the rule can never permanently lock a customer out.
    const activeSessions = await db.radiusSession.findMany({
      where: { serviceId: service.id, status: "ACTIVE" },
      select: { id: true, startedAt: true, lastUpdateAt: true, nasDeviceId: true },
    });
    const { fresh, stale } = splitFreshSessions(activeSessions, new Date(), pppoeFreshnessWindowSec(service.nasDevice?.interimIntervalSec));
    if (stale.length) {
      await db.radiusSession.updateMany({ where: { id: { in: stale.map((s) => s.id) } }, data: { status: "STALE" } });
    }
    if (fresh.length) {
      const incomingNas = req.nasIdentifier && req.nasIdentifier !== "unknown-nas"
        ? await db.nASDevice.findUnique({ where: { code: req.nasIdentifier }, select: { id: true, code: true } })
        : null;
      const foreign = incomingNas ? fresh.filter((s) => s.nasDeviceId !== incomingNas.id) : [];
      if (foreign.length) {
        const foreignNas = await db.nASDevice.findMany({
          where: { id: { in: [...new Set(foreign.map((s) => s.nasDeviceId))] } },
          select: { code: true },
        });
        await audit({
          actor: null,
          action: "PPPOE_ONLY_ONE",
          entityType: "Service",
          entityId: service.id,
          after: {
            liveNas: foreignNas.map((n) => n.code).join(",").slice(0, 120),
            attemptedNas: incomingNas?.code ?? req.nasIdentifier.slice(0, 60),
          },
          source: "radius_rest",
          correlationId: req.correlationId ?? newCorrelationId("rad"),
        }).catch(() => undefined);
        return { accept: false, reason: "PPPOE_ONLY_ONE" };
      }
    }
  }

  const attrs = await buildAuthorizationAttributes(sub.id);
  if (!attrs.accept) return { accept: false, reason: attrs.reason };

  // First fully-accepted CPE MAC binds (BR-043). The conditional update is the
  // race gate: two first-use authorizes in flight — only the one that flips
  // the null column wins; the loser is rejected exactly like a late mismatch.
  if (pppoeBindDevice) {
    const bound = await db.service.updateMany({
      where: { id: service.id, boundDeviceIdentity: null },
      data: { boundDeviceIdentity: pppoeBindDevice, boundDeviceAt: new Date() },
    });
    if (bound.count === 0) {
      const row = await db.service.findUnique({
        where: { id: service.id },
        select: { boundDeviceIdentity: true },
      });
      if (row?.boundDeviceIdentity && canonicalMac(row.boundDeviceIdentity) !== pppoeBindDevice) {
        return { accept: false, reason: "PPPOE_DEVICE_MISMATCH" };
      }
    } else {
      await audit({
        actor: null,
        action: "PPPOE_DEVICE_BOUND",
        entityType: "Service",
        entityId: service.id,
        after: {
          device: pppoeBindDevice,
          nas: req.nasIdentifier.slice(0, 60),
        },
        source: "radius_rest",
        correlationId: req.correlationId ?? newCorrelationId("rad"),
      }).catch(() => undefined);
    }
  }

  // SOCIAL scope on the subscriber path: only HOTSPOT-type services get the
  // app-scoped address list — a PPPoE CPE NATs a whole household, so scoping
  // its WAN IP would restrict everyone behind the router.
  return {
    accept: true,
    serviceId: service.id,
    subscriptionId: sub.id,
    reply: attrs.reply,
    control: { "Cleartext-Password": service.radiusSecret },
    social: service.type === "HOTSPOT" ? attrs.social : undefined,
  };
}

/** TAD §10.3: network attributes for the target NAS, reflecting entitlement + FUP state. */
async function buildAuthorizationAttributes(subscriptionId: string, allowSocialScope = false): Promise<{ accept: boolean; reason?: string; reply: Record<string, string | number>; social?: { listName: string; apps: SocialAppKey[]; nasDeviceId: string | null } }> {
  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId },
    include: {
      product: true,
      fupPolicy: true,
      service: { include: { nasDevice: true } },
      fupCounters: { orderBy: { periodKey: "desc" }, take: 1 },
    },
  });
  if (!sub) return { accept: false, reason: "SUBSCRIPTION_NOT_FOUND", reply: {} };

  const now = new Date();
  // A fixed data bundle must not be revived by replaying its voucher after the
  // paid allowance and any still-valid rollover have been consumed. Null means
  // unlimited; remainingMb() applies rollover-first attribution consistently.
  if (sub.dataAllowanceMb !== null && remainingMb(sub, now) <= 0) {
    return { accept: false, reason: "DATA_ALLOWANCE_EXHAUSTED", reply: {} };
  }
  // FR-REN-011: expired-with-grace authorisation — session ends at the grace
  // boundary and speeds are throttled to the configured grace rate so the NAS
  // keeps the customer reachable (and renewals can land) without full service.
  const inGrace = sub.status === "EXPIRED" && sub.graceUntilAt && sub.graceUntilAt > now;
  const sessionTimeoutSec = inGrace && sub.graceUntilAt
    ? Math.max(60, Math.floor((sub.graceUntilAt.getTime() - now.getTime()) / 1000))
    : sub.expiryTime
      ? Math.max(60, Math.floor((sub.expiryTime.getTime() - now.getTime()) / 1000))
      : 3600;
  let graceThrottle = 2048;
  const graceSetting = await db.systemSetting.findUnique({ where: { key: "grace_throttle_kbps" } });
  if (graceSetting) graceThrottle = parseInt(graceSetting.value, 10) || 2048;

  // BR-021 / TAD §10.4: interim interval — per-NAS value wins, else SystemSetting, else 300
  let interim = sub.service.nasDevice?.interimIntervalSec ?? 0;
  if (!interim) {
    const setting = await db.systemSetting.findUnique({ where: { key: "interim_interval_sec" } });
    interim = setting ? parseInt(setting.value, 10) || 300 : 300;
  }

  let idle = 600;
  const idleSetting = await db.systemSetting.findUnique({ where: { key: "idle_timeout_sec" } });
  if (idleSetting) idle = parseInt(idleSetting.value, 10) || 600;

  let dlKbps = sub.speedSnapshotDl ?? sub.product.downloadKbps ?? 10240;
  let ulKbps = sub.speedSnapshotUl ?? sub.product.uploadKbps ?? 5120;
  if (inGrace) {
    dlKbps = Math.min(dlKbps, graceThrottle);
    ulKbps = Math.min(ulKbps, graceThrottle);
  }

  // BR-029/BR-032: FUP enforcement state shapes the authorisation attributes
  const fupState = sub.fupState;
  if (sub.fupPolicy && (fupState === "RESTRICTED" || fupState === "THRESHOLD_REACHED" || fupState === "ENFORCEMENT_PENDING")) {
    if (sub.fupPolicy.postAction === "BLOCK") {
      return { accept: false, reason: "FUP_BLOCKED", reply: {} };
    }
    if (sub.fupPolicy.postSpeedKbps) {
      dlKbps = Math.min(dlKbps, sub.fupPolicy.postSpeedKbps);
      ulKbps = Math.min(ulKbps, sub.fupPolicy.postSpeedKbps);
    }
  }

  const reply: Record<string, string | number> = {
    // TAD §10.3 attribute set — validated against the lab NAS in the acceptance run
    "Session-Timeout": sessionTimeoutSec,
    "Idle-Timeout": idle,
    "Acct-Interim-Interval": interim,
    "WISPr-Bandwidth-Max-Down": dlKbps * 1000, // WISPr uses bits/s
    "WISPr-Bandwidth-Max-Up": ulKbps * 1000,
    "Mikrotik-Rate-Limit": `${ulKbps}k/${dlKbps}k`, // RouterOS rx/tx = client upload/download
  };
  if (sub.dataAllowanceMb) reply["Heedfx-Data-Allowance-Mb"] = sub.dataAllowanceMb; // informational VSA
  const rolloverAvail = activeRolloverMb(sub, now);
  if (rolloverAvail > 0) reply["Heedfx-Rollover-Mb"] = Math.round(rolloverAvail); // informational VSA — banked unused data still inside its grace window
  // SOCIAL bundle: put the session IP into the app-set-bound managed address
  // list. The NAS ruleset enforces the scope; list membership is dynamic and
  // RouterOS removes it when the hotspot session ends.
  let social: { listName: string; apps: SocialAppKey[]; nasDeviceId: string | null } | undefined;
  if (allowSocialScope && sub.product.category === SOCIAL_CATEGORY) {
    const apps = parseAppScope(sub.product.appScopeJson);
    if (apps.length > 0) {
      const { listName } = buildSocialRuleset(apps);
      reply["Mikrotik-Address-List"] = listName;
      social = { listName, apps, nasDeviceId: sub.service.nasDevice?.id ?? null };
    }
  }
  return { accept: true, reply, social };
}

// ---------------------------------------------------------------------------
// Accounting ingestion (FR-RAD-004..012, TAD §10.4/10.5)
// ---------------------------------------------------------------------------

const GIGA = 4294967296; // 2^32 — counter rollover per FR-RAD-011
// Accept up to 100 TB per RADIUS session. Values beyond this are rejected,
// never clamped: charging even a clamp value can falsely exhaust a subscriber's
// allowance and trigger a real FUP/CoA disconnect.


export function assembleRadiusCounterMb(
  octets?: number,
  gigawords?: number,
): { value?: number; anomaly?: "COUNTER_INVALID" | "COUNTER_IMPLAUSIBLE" } {
  if (octets === undefined && gigawords === undefined) return {};
  const validU32 = (value: number | undefined) =>
    value === undefined || (Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff);
  if (!validU32(octets) || !validU32(gigawords)) return { anomaly: "COUNTER_INVALID" };
  const mb = ((gigawords ?? 0) * GIGA + (octets ?? 0)) / 1048576;
  if (!Number.isFinite(mb) || mb > MAX_ACCOUNTING_COUNTER_MB) return { anomaly: "COUNTER_IMPLAUSIBLE" };
  return { value: Number(mb.toFixed(3)) };
}

export type RadiusAccountingPayload = {
  statusType: "START" | "INTERIM" | "STOP" | "ACCOUNTING_ON" | "ACCOUNTING_OFF";
  sessionKey: string; // Stable platform key (Acct-Unique-Session-Id)
  acctSessionId?: string; // Original NAS Acct-Session-Id for RFC 5176 targeting
  userName: string;
  nasIdentifier: string;
  nasIp?: string;
  /** Packet-Src-IP-Address set by FreeRADIUS; never trust NAS-IP-Address for this check. */
  radiusSourceIp?: string;
  framedIp?: string;
  inputOctets?: number; // raw 32-bit counter
  inputGigawords?: number;
  outputOctets?: number;
  outputGigawords?: number;
  sessionTimeSec?: number;
  acctDelayTimeSec?: number; // RFC 2866 Acct-Delay-Time; used to estimate NAS event time
  calledStationId?: string;
  callingStationId?: string;
  reportedAt?: Date;
  correlationId?: string;
};

/** Compare the packet source with the exact configured RADIUS source address. */
export function radiusSourceMatches(configured: string, observed: string | undefined, required = true): boolean {
  if (!observed) return !required;
  // NASDevice.ipAddress is validated and stored as a bare IP literal (no port,
  // CIDR, hostname or URL). Compare the FreeRADIUS packet-source literal exactly;
  // do not accept NAS-IP-Address or any caller-provided forwarded header here.
  // Both values are canonical bare IPv4 literals. Do not normalize whitespace,
  // brackets, ports or alternate representations into an authorization match.
  return isIP(configured) === 4 && isIP(observed) === 4 && configured === observed;
}

/** Resolve only a pre-registered NAS. Accounting must never provision trust. */
async function resolveNas(identifier: string, sourceIp?: string, correlationId?: string) {
  if (!identifier) return null;
  const nas = await db.nASDevice.findUnique({ where: { code: identifier } });
  if (!nas) return null;
  if (!radiusSourceMatches(nas.ipAddress, sourceIp, process.env.NODE_ENV !== "test")) return null;

  // Update liveness only after the observed UDP source has been verified.
  // A liveness-write failure must not discard an otherwise valid accounting
  // packet; the packet/session write path will report its own persistence error.
  await db.nASDevice.updateMany({ where: { id: nas.id }, data: { lastSeenAt: new Date() } })
    .catch((error) => logEvent("warn", "nas", "nas.last_seen_update_failed", {
      source: "RADIUS_ACCOUNTING",
      nasFingerprint: fingerprintLogValue(nas.code),
      correlationId: correlationId ?? null,
      errorName: error instanceof Error ? error.name : "UnknownError",
    }));
  return nas;
}
/** Estimate NAS event time from RFC 2866 Acct-Delay-Time, capped to one day. */
export function accountingReportedAt(receivedAt: Date, acctDelayTimeSec?: number): Date {
  const delay = Number.isSafeInteger(acctDelayTimeSec) && (acctDelayTimeSec ?? 0) >= 0 && (acctDelayTimeSec ?? 0) <= 4294967295
    ? Math.min(86400, acctDelayTimeSec ?? 0)
    : 0;
  return new Date(receivedAt.getTime() - delay * 1000);
}

export async function ingestAccounting(p: RadiusAccountingPayload): Promise<{ processed: boolean; anomaly?: string; sessionId?: string }> {
  if (p.sessionTimeSec !== undefined &&
      (!Number.isSafeInteger(p.sessionTimeSec) || p.sessionTimeSec < 0 || p.sessionTimeSec > 2147483647)) {
    return { processed: false, anomaly: "SESSION_TIME_INVALID" };
  }
  if (p.acctDelayTimeSec !== undefined &&
      (!Number.isSafeInteger(p.acctDelayTimeSec) || p.acctDelayTimeSec < 0 || p.acctDelayTimeSec > 4294967295)) {
    return { processed: false, anomaly: "ACCT_DELAY_INVALID" };
  }
  if (p.reportedAt && !Number.isFinite(p.reportedAt.getTime())) {
    return { processed: false, anomaly: "REPORTED_AT_INVALID" };
  }
  const corr = p.correlationId ?? newCorrelationId("rad");
  const eventReportedAt = p.reportedAt ?? accountingReportedAt(new Date(), p.acctDelayTimeSec);
  // Defensive length caps — rlm_rest payloads are attacker-shapeable once the
  // secret leaks; unbounded strings poison rows and logs (adversarial sweep).
  if (!p.statusType || !p.nasIdentifier) return { processed: false, anomaly: "VALIDATION" };
  const nas = await resolveNas(p.nasIdentifier.slice(0, 60), p.radiusSourceIp, corr);
  if (!nas) return { processed: false, anomaly: "UNKNOWN_NAS" };
  // Once administratively disabled, a NAS may send its final STOP/Accounting-Off
  // but cannot create or refresh sessions by continuing to send Start/Interim.
  if (nas.status !== "ONLINE" && p.statusType !== "STOP" && p.statusType !== "ACCOUNTING_OFF") {
    return { processed: false, anomaly: "NAS_NOT_ONLINE" };
  }
  // Accounting-On/Off are NAS lifecycle notifications, not subscriber
  // usage events. A reboot can suppress individual Stop packets, leaving
  // sessions falsely ACTIVE forever. Retire the NAS's current active sessions
  // as STALE on either lifecycle boundary; a delayed final Stop can still be
  // applied later by processAccountingEvent without losing its counters.
  if (p.statusType === "ACCOUNTING_ON" || p.statusType === "ACCOUNTING_OFF") {
    await db.radiusSession.updateMany({
      // A delayed/replayed NAS lifecycle packet must not retire sessions
      // created or refreshed after the packet's actual event time. Acct-
      // Delay-Time is already applied to eventReportedAt above. Strictly
      // older sessions are candidates for stale retirement; equal/newer
      // timestamps are preserved to avoid a boundary race with fresh Start.
      where: { nasDeviceId: nas.id, status: "ACTIVE", lastUpdateAt: { lt: eventReportedAt } },
      data: {
        status: "STALE",
        stoppedAt: eventReportedAt,
        lastUpdateAt: eventReportedAt,
      },
    });
    return { processed: true, anomaly: p.statusType, sessionId: undefined };
  }

  const sessionKey = p.sessionKey.slice(0, 128);
  const acctSessionId = p.acctSessionId?.slice(0, 128) || null;
  const userName = p.userName.slice(0, 128);
  if (!sessionKey || !userName) return { processed: false, anomaly: "VALIDATION" };

  // Counter assembly incl. 32-bit octets + gigawords (FR-RAD-011). Reject
  // malformed or implausible totals before creating/updating any session.
  const inputCounter = assembleRadiusCounterMb(p.inputOctets, p.inputGigawords);
  const outputCounter = assembleRadiusCounterMb(p.outputOctets, p.outputGigawords);
  if (inputCounter.anomaly || outputCounter.anomaly) {
    return { processed: false, anomaly: inputCounter.anomaly ?? outputCounter.anomaly };
  }
  const inMb = inputCounter.value;
  const outMb = outputCounter.value;
  if ((inMb ?? 0) + (outMb ?? 0) > MAX_ACCOUNTING_COUNTER_MB) {
    return { processed: false, anomaly: "COUNTER_IMPLAUSIBLE" };
  }

  // Session owner resolution. Subscriber credentials resolve through the
  // service networkIdentity; voucher-credential sessions (hotspot captive
  // portal: the NAS sends User-Name = voucher code) resolve through the
  // voucher's subscription and land on the walk-in service that redeemed the
  // code — otherwise every hotspot session would be dropped as UNKNOWN_USER
  // and hotspot usage would never reach FUP (found wiring the captive portal).
  let serviceId: string | null = (await findServiceByUser(p.userName))?.id ?? null;
  let voucherSubId: string | null = null;
  let reconnectSubId: string | null = null;
  if (!serviceId && p.userName.startsWith("HFXD-")) {
    // A revoked/expired credential must still resolve historical STOP packets
    // so final octet counters are not lost when credentials are rotated.
    const credential = await db.hotspotReconnectCredential.findUnique({
      where: { username: p.userName },
      select: { subscriptionId: true, serviceId: true },
    });
    if (credential) {
      reconnectSubId = credential.subscriptionId;
      serviceId = credential.serviceId;
    }
  }
  if (!serviceId) {
    const voucher = await db.voucher.findUnique({
      where: { code: p.userName },
      include: { subscription: { select: { id: true, serviceId: true } } },
    });
    if (voucher?.subscription) {
      voucherSubId = voucher.subscription.id;
      serviceId = voucher.subscription.serviceId;
    }
  }
  if (!serviceId) return { processed: false, anomaly: "UNKNOWN_USER" };

  const session = await db.radiusSession.findUnique({ where: { sessionKey } });
  const service = await db.service.findUnique({
    where: { id: serviceId },
    select: { type: true, nasDeviceId: true, networkIdentity: true, boundDeviceIdentity: true },
  });
  if (!service) return { processed: false, anomaly: "UNKNOWN_USER" };
  // Accounting is not an authorization token. A compromised but registered
  // NAS must not be able to invent sessions/usage for a service provisioned
  // on another NAS. Mirror the NAS and device bindings enforced at Access-
  // Accept before creating a new RadiusSession.
  if (session && !session.callingStationId && p.callingStationId) {
    // Legacy session rows may predate Calling-Station-Id persistence. Before
    // filling that empty binding, verify the observed device against the
    // service's authoritative hotspot/PPPoE device identity.
    if (service.type === "HOTSPOT" &&
        !voucherRadiusDeviceMatches(service.networkIdentity ?? "", p.callingStationId)) {
      return { processed: false, anomaly: "CALLING_STATION_MISMATCH", sessionId: session.id };
    }
    if (service.type === "PPPOE" && service.boundDeviceIdentity &&
        pppoeDeviceVerdict(service.boundDeviceIdentity, p.callingStationId) !== "MATCH") {
      return { processed: false, anomaly: "CALLING_STATION_MISMATCH", sessionId: session.id };
    }
  }

  if (!session) {
    // Apply the current service-to-NAS/device binding when a packet would
    // create a new session (including Stop-without-Start). For an existing
    // session, the immutable RadiusSession NAS/owner/Calling-Station bindings
    // below are authoritative even if an admin has since re-provisioned the
    // service onto a different NAS.
    const observedStation = p.callingStationId;
    if (service.nasDeviceId && service.nasDeviceId !== nas.id) {
      return { processed: false, anomaly: "SESSION_NAS_MISMATCH" };
    }
    if (service.type === "HOTSPOT" &&
        (!service.nasDeviceId || service.nasDeviceId !== nas.id ||
          !observedStation || !voucherRadiusDeviceMatches(service.networkIdentity ?? "", observedStation))) {
      return { processed: false, anomaly: "CALLING_STATION_MISMATCH" };
    }
    if (service.type === "PPPOE" && service.boundDeviceIdentity &&
        pppoeDeviceVerdict(service.boundDeviceIdentity, observedStation) !== "MATCH") {
      return { processed: false, anomaly: "CALLING_STATION_MISMATCH" };
    }
  }

  let sessionToUpdate = session;
  if (!sessionToUpdate) {
    let subscriptionId: string | null = voucherSubId ?? reconnectSubId;
    if (!subscriptionId) {
      const subs = await db.subscription.findMany({ where: { serviceId } });
      const pick = activeSubscriptionOf(subs);
      subscriptionId = pick.sub?.id ?? null;
    }
    try {
      sessionToUpdate = await db.radiusSession.create({
        data: {
          sessionKey,
          acctSessionId,
          subscriptionId,
          serviceId,
          username: userName,
          nasDeviceId: nas.id,
          framedIp: p.framedIp?.slice(0, 45) ?? null,
          callingStationId: p.callingStationId?.slice(0, 64) ?? null,
          // A Stop can arrive without a retained Start (lost Start, NAS
          // reboot, or FreeRADIUS restart). Create an open synthetic session
          // and let the normal atomic accounting transaction apply final
          // counters and close it; dropping this Stop loses billable usage.
          status: "ACTIVE",
          startedAt: p.statusType === "STOP" && p.sessionTimeSec !== undefined
            ? new Date(eventReportedAt.getTime() - p.sessionTimeSec * 1000)
            : eventReportedAt,
        },
      });
    } catch (err) {
      // Retransmitted concurrent START won the unique sessionKey — reuse its row
      // instead of surfacing a 500 to rlm_rest (L5 sweep finding).
      if ((err as { code?: string }).code === "P2002") {
        sessionToUpdate = await db.radiusSession.findUnique({ where: { sessionKey } });
      } else {
        throw err;
      }
    }
    if (sessionToUpdate && acctSessionId && !sessionToUpdate.acctSessionId) {
      sessionToUpdate = await db.radiusSession.update({ where: { id: sessionToUpdate.id }, data: { acctSessionId } });
    }
    // Missing Start is not a reason to discard final counters. The session
    // created above is intentionally ACTIVE until processAccountingEvent
    // atomically persists this Stop and marks it STOPPED.
  }
  // A session key is globally unique, but it is not an authorization token.
  // Never let a different registered NAS mutate an existing session by replaying
  // or guessing its Acct-Unique-Session-Id.
  if (sessionToUpdate && sessionToUpdate.nasDeviceId !== nas.id) {
    return { processed: false, anomaly: "SESSION_NAS_MISMATCH", sessionId: sessionToUpdate.id };
  }
  if (sessionToUpdate && sessionToUpdate.serviceId !== serviceId) {
    return { processed: false, anomaly: "SESSION_OWNER_MISMATCH", sessionId: sessionToUpdate.id };
  }

  if (sessionToUpdate?.callingStationId && p.callingStationId &&
      macKey(sessionToUpdate.callingStationId) !== macKey(p.callingStationId.slice(0, 64))) {
    // Calling-Station-Id is a session binding, not a mutable display field.
    // A changed MAC must not retarget an existing session's CoA/Disconnect
    // identity. Preserve the original value and quarantine the packet.
    return { processed: false, anomaly: "CALLING_STATION_MISMATCH", sessionId: sessionToUpdate.id };
  }
  if (session && sessionToUpdate && p.callingStationId && !sessionToUpdate.callingStationId) {
    sessionToUpdate = await db.radiusSession.update({
      where: { id: sessionToUpdate.id },
      data: { callingStationId: p.callingStationId.slice(0, 64) },
    });
  }

  return processAccountingEvent({
    sessionKey,
    eventType: p.statusType,
    inputOctetsMb: inMb === undefined ? undefined : Number(inMb.toFixed(3)),
    outputOctetsMb: outMb === undefined ? undefined : Number(outMb.toFixed(3)),
    sessionTimeSec: p.sessionTimeSec,
    reportedAt: eventReportedAt,
    correlationId: corr,
  });
}
