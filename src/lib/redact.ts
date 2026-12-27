// Response redaction — one choke point for credentials that must never leave
// the platform (adversarial sweep round 3). The NAS gateway adapter config and
// the PPPoE RADIUS secret are write-only per schema (BR-025): staff-facing
// detail endpoints must project them away instead of leaking the full row to
// every holder of a broad read permission (subscriptions.read is held by
// SUPPORT_AGENT and FINANCE_MANAGER, not only by network operators).
import type { NASDevice, Service } from "@/lib/prisma-client";

/**
 * NAS device projection safe for non-network roles: identity + operational
 * metadata only. Strips apiBaseUri/apiUsername/apiSecret/coaSecret (gateway
 * credentials) and ipAddress (internal topology) — /api/network keeps the
 * full row for the operators who own those credentials.
 */
export type NasDevicePublic = Pick<
  NASDevice,
  "id" | "code" | "name" | "vendor" | "model" | "softwareVersion" | "site" | "status" | "capabilitiesJson" | "interimIntervalSec" | "lastSeenAt"
>;

export function redactNasDevice(n: NASDevice | null | undefined): NasDevicePublic | null {
  if (!n) return null;
  return {
    id: n.id,
    code: n.code,
    name: n.name,
    vendor: n.vendor,
    model: n.model,
    softwareVersion: n.softwareVersion,
    site: n.site,
    status: n.status,
    capabilitiesJson: n.capabilitiesJson,
    interimIntervalSec: n.interimIntervalSec,
    lastSeenAt: n.lastSeenAt,
  };
}

/** Strips the PPPoE RADIUS secret (the subscriber's password on the NAS). */
export type ServicePublic = Omit<Service, "radiusSecret"> & { radiusSecret: null };

export function redactService(s: Service | null | undefined): ServicePublic | null {
  if (!s) return null;
  const { radiusSecret: _drop, ...rest } = s;
  void _drop;
  return { ...rest, radiusSecret: null };
}

/**
 * Deep-walks an arbitrary JSON-ready payload and nulls credential-bearing
 * fields wherever they appear — a belt-and-braces pass for routes that embed
 * whole relations (subscription rows include service rows include nasDevice).
 * Field names matched case-insensitively: radiusSecret, apiSecret, coaSecret,
 * apiUsername, apiBaseUri, hotspotAddress, ipAddress and passwordHash.
 */
const SECRET_KEYS = new Set([
  "radiussecret",
  "apisecret",
  "coasecret",
  "apiusername",
  "apibaseuri",
  "ipaddress",
  "hotspotaddress",
  "passwordhash",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function stripSecretsDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => stripSecretsDeep(v)) as unknown as T;
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.has(k.toLowerCase()) ? null : stripSecretsDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}
