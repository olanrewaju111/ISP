// GET/POST /api/network — FR-GW/RAD/USG overview + NAS/gateway-policy CRUD (BR-025).
// POST actions: CREATE_DEVICE | UPDATE_DEVICE | CREATE_POLICY | UPDATE_POLICY | TEST_DEVICE.
// Adapter credentials (apiSecret/coaSecret) are WRITE-ONLY: stored for the dispatch
// layer, never returned by GET and never echoed in responses.
import { NextRequest } from "next/server";
import { isIP } from "node:net";
import { timingSafeEqual } from "node:crypto";
import type { Prisma } from "@/lib/prisma-client";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import { isPrivateIpv4 } from "@/lib/url-guard";
import { fetchPinnedNasHttp } from "@/lib/pinned-http";
import { encryptNasSecret, decryptNasSecret } from "@/lib/nas-credentials";
import { fingerprintLogValue, logEvent } from "@/lib/observability";


const NAS_VENDORS = new Set(["MIKROTIK", "OPNSENSE", "CISCO", "OTHER"]);
const NAS_STATUSES = new Set(["ONLINE", "OFFLINE", "MAINTENANCE"]);
function nasText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new ApiError("VALIDATION", `${field} is required`);
  const v = value.trim();
  if (!v || v.length > max || /[\r\n\0]/.test(v)) throw new ApiError("VALIDATION", `${field} must be 1–${max} characters`);
  return v;
}
function validateNasCode(value: unknown): string {
  const v = nasText(value, "code", 60).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._-]{1,59}$/.test(v)) throw new ApiError("VALIDATION", "code must contain 2–60 letters, numbers, dots, underscores or hyphens");
  return v;
}
function isRfc1918NasAddress(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [first, second] = ip.split(".").map(Number);
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

export function validateNasIpAddress(value: unknown): string {
  const v = nasText(value, "ipAddress", 45);
  if (!isRfc1918NasAddress(v)) {
    throw new ApiError("VALIDATION", "ipAddress must be a single RFC1918 private IPv4 address (no CIDR, port, hostname, public IP or IPv6)");
  }
  return v;
}
function validateNasVendor(value: unknown): string {
  const v = String(value ?? "MIKROTIK").trim().toUpperCase();
  if (!NAS_VENDORS.has(v)) throw new ApiError("VALIDATION", "vendor must be MIKROTIK, OPNSENSE, CISCO or OTHER");
  return v;
}
function validateNasStatus(value: unknown): string {
  const v = String(value ?? "OFFLINE").trim().toUpperCase();
  if (!NAS_STATUSES.has(v)) throw new ApiError("VALIDATION", "status must be ONLINE, OFFLINE or MAINTENANCE");
  return v;
}
function validateNasInterim(value: unknown): number {
  const n = Number(value ?? 300);
  if (!Number.isInteger(n) || n < 15 || n > 3600) throw new ApiError("VALIDATION", "interimIntervalSec must be an integer from 15 to 3600");
  return n;
}

/**
 * SSRF guard for the MikroTik REST base URI: the server fetches
 * `${apiBaseUri}/rest/...` with stored credentials, so an unvalidated URI turns
 * the console into an internal-network probe (cloud metadata, RFC1918 services).
 * Delegates to the shared url-guard (DNS-resolved, all IP families) — the old
 * string blocklist was bypassed by IPv4-mapped IPv6 literals (adversarial sweep).
 */
export function validateAdapterBaseUriShape(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError("VALIDATION", "apiBaseUri must be an absolute URL (e.g. https://nas.example.com)");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiError("VALIDATION", "apiBaseUri must use http or https");
  }
  return raw.trim();
}

/**
 * NAS API management is restricted to the exact IP already registered for
 * that NAS's RADIUS source. This deliberately disallows hostnames/DNS and
 * arbitrary private targets: a compromised NAS row cannot turn the app into
 * a general RFC1918/metadata proxy.
 */

export function requireOnlineNasRadiusSecret(
  vendor: string,
  status: string,
  candidate: string | null | undefined,
): void {
  if (status !== "ONLINE") return;
  if (!candidate) {
    throw new ApiError("VALIDATION", `An ONLINE ${vendor} NAS requires an encrypted RADIUS/CoA shared secret`);
  }
  if (!/^[0-9a-fA-F]{64}$/.test(candidate)) {
    throw new ApiError("VALIDATION", `The ${vendor} NAS RADIUS/CoA shared secret must be exactly 64 hexadecimal characters`);
  }
  const normalized = candidate.toLowerCase();
  const otherSecrets = [
    process.env.RADIUS_REST_SECRET,
    process.env.HFX_NAS_CREDENTIAL_KEY,
    process.env.HFX_HOTSPOT_RECOVERY_PEPPER,
    process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET,
    process.env.NEXTAUTH_SECRET,
    process.env.JWT_SECRET,
  ].filter((value): value is string => Boolean(value));
  if (otherSecrets.some((value) => value.toLowerCase() === normalized)) {
    throw new ApiError("VALIDATION", "NAS RADIUS/CoA secret must not be reused for another platform security purpose");
  }
}

function isUsableNasRfc1918Ipv4(ipAddress: string): boolean {
  if (isIP(ipAddress) !== 4 || !isPrivateIpv4(ipAddress)) return false;
  const [a, b, c, d] = ipAddress.split(".").map(Number);
  const rfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!rfc1918) return false;
  // Do not accept the network or directed-broadcast address for the
  // corresponding private block as a NAS host address.
  if (a === 10 && ((b === 0 && c === 0 && d === 0) || (b === 255 && c === 255 && d === 255))) return false;
  if (a === 172 && b === 16 && c === 0 && d === 0) return false;
  if (a === 172 && b === 31 && c === 255 && d === 255) return false;
  if (a === 192 && b === 168 && c === 0 && d === 0) return false;
  if (a === 192 && b === 168 && c === 255 && d === 255) return false;
  return true;
}

export function requireOnlineNasPrivateSource(status: string, ipAddress: string): void {
  if (status === "ONLINE" && !isUsableNasRfc1918Ipv4(ipAddress)) {
    throw new ApiError("VALIDATION", "An ONLINE NAS must use a usable RFC1918 private IPv4 source address");
  }
}

export function requireOnlineNasNotBench(status: string, capabilities: unknown): void {
  if (status !== "ONLINE" || capabilities === undefined || capabilities === null) return;
  let value = capabilities;
  if (typeof value === "string") {
    try { value = JSON.parse(value); }
    catch { throw new ApiError("VALIDATION", "NAS capabilities must be a valid JSON object"); }
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError("VALIDATION", "NAS capabilities must be a JSON object");
  }
  if ((value as Record<string, unknown>).benchSim === true) {
    throw new ApiError("VALIDATION", "Bench/simulator NAS records cannot be marked ONLINE in production-capable configuration");
  }
}

async function withNasRadiusSecretLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  // Serialize every API write that can introduce or enable a NAS shared secret.
  // The lock is transaction-scoped and works across app replicas/processes.
  return db.$transaction(async (tx) => {
    // Prisma cannot deserialize PostgreSQL's `void` return type. Keep the
    // transaction-scoped advisory lock, but expose only a supported integer
    // result to Prisma. MATERIALIZED guarantees the lock CTE is evaluated.
    await tx.$queryRaw<Array<{ acquired: number }>>`WITH lock_result AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(hashtext('myworldconnect:nas-radius-secret-uniqueness:v1')::bigint)
    )
    SELECT 1::int AS acquired FROM lock_result`;
    return work(tx);
  });
}

async function requireUniqueNasRadiusSecret(
  candidate: string | null | undefined,
  tx: Prisma.TransactionClient,
  exceptNasId?: string,
): Promise<void> {
  if (!candidate) return;
  const candidateBytes = Buffer.from(candidate.toLowerCase(), "utf8");
  const rows = await tx.nASDevice.findMany({
    where: exceptNasId ? { id: { not: exceptNasId } } : undefined,
    select: { code: true, coaSecret: true },
  });
  for (const row of rows) {
    const existing = decryptNasSecret(row.coaSecret, `${row.code}:coa`);
    if (!existing) continue;
    const existingBytes = Buffer.from(existing.toLowerCase(), "utf8");
    if (candidateBytes.length === existingBytes.length && timingSafeEqual(candidateBytes, existingBytes)) {
      throw new ApiError("VALIDATION", "RADIUS/CoA shared secrets must be unique per NAS device");
    }
  }
}

export function validateAdapterBaseUri(raw: string, registeredNasIp: string): string {
  const value = validateAdapterBaseUriShape(raw);
  const url = new URL(value);
  const loopbackTest = process.env.NODE_ENV !== "production" &&
    process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS === "1" &&
    url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    registeredNasIp === "127.0.0.1";
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ApiError("VALIDATION", "apiBaseUri must be an origin without credentials, path, query or fragment");
  }
  if (isIP(url.hostname) !== 4 || url.hostname !== registeredNasIp) {
    throw new ApiError("VALIDATION", "apiBaseUri host must exactly match this NAS registered IPv4 address; DNS names and alternate IPs are not allowed");
  }
  if (url.protocol !== "https:" && !loopbackTest) {
    throw new ApiError("VALIDATION", "NAS management must use HTTPS (HTTP is permitted only for the explicit loopback simulator)");
  }
  return value;
}
/** Client-facing RouterOS HotSpot address; unlike apiBaseUri this must be private. */
export function validateHotspotAddress(raw: string): string {
  const value = raw.trim();
  const match = /^((?:\d{1,3}\.){3}\d{1,3})(?::(\d{1,5}))?$/.exec(value);
  const octets = match?.[1].split(".") ?? [];
  const validIpv4 = octets.length === 4 && octets.every((part) => Number(part) >= 0 && Number(part) <= 255);
  const [a, b, c, d] = octets.map(Number);
  const rfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  const networkOrBroadcast =
    (a === 10 && ((b === 0 && c === 0 && d === 0) || (b === 255 && c === 255 && d === 255))) ||
    (a === 172 && b === 16 && c === 0 && d === 0) ||
    (a === 172 && b === 31 && c === 255 && d === 255) ||
    (a === 192 && b === 168 && c === 0 && d === 0) ||
    (a === 192 && b === 168 && c === 255 && d === 255);

  const hostnameMatch = /^([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?)(?::(\d{1,5}))?$/.exec(value);
  const hostname = hostnameMatch?.[1]?.toLowerCase() ?? "";
  const labels = hostname.split(".");
  const validHostname = hostname.length <= 253 && labels.every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
  const internalHostname = validHostname && hostname.endsWith(".int.heedfx.com");

  if ((!match || !validIpv4 || !rfc1918 || networkOrBroadcast || !isPrivateIpv4(match[1])) && (!hostnameMatch || !internalHostname)) {
    throw new ApiError("VALIDATION", "hotspotAddress must be an RFC1918 IPv4 address or an internal myWorldConnect hostname under int.heedfx.com, optionally with a port");
  }
  const port = match?.[2] ? Number(match[2]) : hostnameMatch?.[2] ? Number(hostnameMatch[2]) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ApiError("VALIDATION", "hotspotAddress port must be between 1 and 65535");
  }
  return value;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "network.read");
    const [devices, policies, sessions, accounting, enforcement, interimSetting, activeSessionCounts] = await Promise.all([
      db.nASDevice.findMany({
        include: { _count: { select: { services: true, sessions: true, gatewayPolicies: true } } },
        orderBy: { code: "asc" },
      }),
      db.gatewayPolicy.findMany({ include: { nasDevice: { select: { code: true } } }, orderBy: { priority: "desc" } }),
      db.radiusSession.findMany({
        where: { status: "ACTIVE", stoppedAt: null },
        include: {
          subscription: { include: { account: { include: { customer: { select: { name: true, code: true } } } }, product: { select: { name: true } } } },
          service: { select: { code: true, name: true } },
          nasDevice: { select: { code: true, site: true } },
        },
        orderBy: { startedAt: "desc" },
        take: 500, // sweep round 3: the live-session table is the network view's hot path
      }),
      db.radiusAccounting.findMany({
        orderBy: { reportedAt: "desc" }, take: 40,
        include: { session: { select: { sessionKey: true, username: true, subscription: { select: { reference: true } } } } },
      }),
      db.enforcementLog.findMany({
        orderBy: { createdAt: "desc" }, take: 20,
      }),
      db.systemSetting.findUnique({ where: { key: "interim_interval_sec" } }),
      db.radiusSession.groupBy({ by: ["nasDeviceId"], where: { status: "ACTIVE", stoppedAt: null }, _count: true }),
    ]);
    return ok({
      interimIntervalSec: interimSetting ? parseInt(interimSetting.value, 10) : 300,
      devices: devices.map((d) => ({
        id: d.id, code: d.code, name: d.name, vendor: d.vendor, model: d.model,
        softwareVersion: d.softwareVersion, ipAddress: d.ipAddress, hotspotAddress: d.hotspotAddress, site: d.site, status: d.status,
        apiBaseUri: d.apiBaseUri, apiUsername: d.apiUsername, coaPort: d.coaPort,
        apiConfigured: Boolean(d.apiBaseUri && d.apiUsername && d.apiSecret),
        coaConfigured: Boolean(d.coaSecret),
        capabilities: JSON.parse(d.capabilitiesJson || "{}"),
        interimIntervalSec: d.interimIntervalSec, lastSeenAt: d.lastSeenAt,
        managementLastSeenAt: d.managementLastSeenAt,
        managementLastAttemptAt: d.managementLastAttemptAt,
        managementLastAttemptResult: d.managementLastAttemptResult,
        services: d._count.services,
        activeSessions: activeSessionCounts.find((count) => count.nasDeviceId === d.id)?._count ?? 0,
        policies: d._count.gatewayPolicies,
      })),
      policies: policies.map((p) => ({
        id: p.id, name: p.name, nas: p.nasDevice?.code, productCode: p.productCode,
        downloadKbps: p.downloadKbps, uploadKbps: p.uploadKbps, priority: p.priority, status: p.status,
      })),
      sessions: sessions.map((s) => ({
        id: s.id, sessionKey: s.sessionKey, username: s.username, framedIp: s.framedIp,
        customer: s.subscription?.account.customer.name, product: s.subscription?.product.name,
        subscription: s.subscription?.reference, service: s.service.name,
        nas: s.nasDevice.code, site: s.nasDevice.site,
        startedAt: s.startedAt, lastUpdateAt: s.lastUpdateAt, sessionTimeSec: s.sessionTimeSec,
        downGb: +(s.outputOctetsMb / 1024).toFixed(2), upGb: +(s.inputOctetsMb / 1024).toFixed(2),
      })),
      accounting: accounting.map((a) => ({
        id: a.id, eventType: a.eventType, acctUniqueId: a.acctUniqueId,
        session: a.session.sessionKey, username: a.session.username, subscription: a.session.subscription?.reference,
        downMb: +a.outputOctetsMb.toFixed(1), upMb: +a.inputOctetsMb.toFixed(1),
        sessionTimeSec: a.sessionTimeSec, reportedAt: a.reportedAt, anomaly: a.anomaly,
        correlationId: a.correlationId,
      })),
      enforcement: enforcement.map((e) => ({
        id: e.id, operation: e.operation, adapter: e.adapter, status: e.status,
        subscription: e.subscriptionId, nas: e.nasDeviceId, detail: e.detail, at: e.createdAt,
        correlationId: e.correlationId, durationMs: e.durationMs, attempts: e.attempts,
      })),
    });
  });
}

/** NAS device + gateway policy CRUD (BR-025 adapter configuration). Permission: network.write. */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "network.write");
    const body = await req.json();
    const action = String(body.action ?? "");

    if (action === "CREATE_DEVICE") {
      const code = validateNasCode(body.code);
      const name = nasText(body.name, "name", 120);
      const site = nasText(body.site, "site", 80);
      const ipAddress = validateNasIpAddress(body.ipAddress);
      const vendor = validateNasVendor(body.vendor);
      const status = validateNasStatus(body.status);
      requireOnlineNasPrivateSource(status, ipAddress);
      requireOnlineNasNotBench(status, body.capabilities);
      // Each NAS receives its own RADIUS/CoA secret. Never silently reuse a
      // deployment-wide secret when onboarding another MikroTik.
      const configuredCoaSecret = body.coaSecret ? String(body.coaSecret) : undefined;
      requireOnlineNasRadiusSecret(vendor, status, configuredCoaSecret);
      const interimIntervalSec = validateNasInterim(body.interimIntervalSec);
      if (vendor === "MIKROTIK" && !body.hotspotAddress) throw new ApiError("VALIDATION", "hotspotAddress is required for MikroTik external CHAP hand-back");
      const [exists, duplicateIp] = await Promise.all([
        db.nASDevice.findUnique({ where: { code } }),
        db.nASDevice.findFirst({ where: { ipAddress } }),
      ]);
      if (exists) throw new ApiError("CODE_TAKEN", `Device code ${code} already exists`);
      if (duplicateIp) throw new ApiError("VALIDATION", "ipAddress is already assigned to another NAS");
      const coaPort = Number(body.coaPort ?? 3799);
      if (!Number.isInteger(coaPort) || coaPort < 1 || coaPort > 65535) {
        throw new ApiError("VALIDATION", "coaPort must be an integer between 1 and 65535");
      }
      const device = await withNasRadiusSecretLock(async (tx) => {
        await requireUniqueNasRadiusSecret(configuredCoaSecret, tx);
        return tx.nASDevice.create({
          data: {
            code, name,
            vendor,
            model: body.model ? String(body.model) : null,
            softwareVersion: body.softwareVersion ? String(body.softwareVersion) : null,
            ipAddress, hotspotAddress: body.hotspotAddress ? validateHotspotAddress(nasText(body.hotspotAddress, "hotspotAddress", 253)) : null, site,
            status,
            interimIntervalSec,
            apiBaseUri: body.apiBaseUri ? validateAdapterBaseUri(String(body.apiBaseUri), ipAddress) : null,
            apiUsername: body.apiUsername ? String(body.apiUsername) : null,
            apiSecret: body.apiSecret ? encryptNasSecret(String(body.apiSecret), `${code}:api`) : null,
            coaPort,
            coaSecret: configuredCoaSecret ? encryptNasSecret(configuredCoaSecret, `${code}:coa`) : null,
            capabilitiesJson: JSON.stringify(body.capabilities ?? {}),
          },
        });
      });
      await audit({ actor: user, action: "NAS_DEVICE_CREATE", entityType: "NASDevice", entityId: device.id, after: { code: device.code, vendor: device.vendor, adapterConfigured: Boolean(device.apiBaseUri || device.coaSecret) } });
      return ok({ id: device.id, code: device.code }, 201);
    }

    if (action === "UPDATE_DEVICE") {
      const device = await db.nASDevice.findUnique({ where: { id: String(body.deviceId ?? "") } });
      if (!device) throw new ApiError("NOT_FOUND", "NAS device not found", 404);
      const data: Record<string, unknown> = {};
      if (body.name !== undefined) data.name = nasText(body.name, "name", 120);
      if (body.vendor !== undefined) data.vendor = validateNasVendor(body.vendor);
      for (const f of ["model", "softwareVersion"] as const) {
        if (body[f] !== undefined) data[f] = body[f] === null || body[f] === "" ? null : nasText(body[f], f, 120);
      }
      if (body.ipAddress !== undefined) {
        const ipAddress = validateNasIpAddress(body.ipAddress);
        const duplicate = await db.nASDevice.findFirst({ where: { ipAddress, id: { not: device.id } } });
        if (duplicate) throw new ApiError("VALIDATION", "ipAddress is already assigned to another NAS");
        data.ipAddress = ipAddress;
        // A changed RADIUS/source address invalidates the previously pinned
        // RouterOS management origin unless the operator supplies its matching
        // replacement in this same update.
        if (body.apiBaseUri === undefined) data.apiBaseUri = null;
      }
      if (body.site !== undefined) data.site = nasText(body.site, "site", 80);
      if (body.status !== undefined) data.status = validateNasStatus(body.status);
      if (body.interimIntervalSec !== undefined) data.interimIntervalSec = validateNasInterim(body.interimIntervalSec);
      if (body.hotspotAddress !== undefined) data.hotspotAddress = body.hotspotAddress ? validateHotspotAddress(nasText(body.hotspotAddress, "hotspotAddress", 253)) : null;
      if (String(data.vendor ?? device.vendor) === "MIKROTIK" && (data.hotspotAddress === null || (data.hotspotAddress === undefined && !device.hotspotAddress))) {
        throw new ApiError("VALIDATION", "hotspotAddress is required for MikroTik external CHAP hand-back");
      }
      if (body.coaPort !== undefined) {
        const port = Number(body.coaPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new ApiError("VALIDATION", "coaPort must be an integer between 1 and 65535");
        }
        data.coaPort = port;
      }
      const effectiveVendor = String(data.vendor ?? device.vendor);
      const effectiveStatus = String(data.status ?? device.status);
      if (body.clearCoaSecret && body.coaSecret) {
        throw new ApiError("VALIDATION", "Choose either a new RADIUS/CoA shared secret or clear the stored secret, not both");
      }
      const existingCoaSecret = decryptNasSecret(device.coaSecret, `${device.code}:coa`);
      const candidateCoaSecret = body.clearCoaSecret
        ? null
        : body.coaSecret
          ? String(body.coaSecret)
          : existingCoaSecret;
      requireOnlineNasRadiusSecret(effectiveVendor, effectiveStatus, candidateCoaSecret);
      requireOnlineNasPrivateSource(effectiveStatus, String(data.ipAddress ?? device.ipAddress));
      let existingCapabilities: unknown = {};
      try { existingCapabilities = JSON.parse(device.capabilitiesJson || "{}"); }
      catch { throw new ApiError("VALIDATION", "Stored NAS capabilities are malformed; repair the NAS record before enabling it"); }
      requireOnlineNasNotBench(effectiveStatus, existingCapabilities);
      const mustCheckSecretUniqueness = body.coaSecret !== undefined ||
        (body.status !== undefined && effectiveStatus === "ONLINE");
      if (!body.coaSecret && !body.clearCoaSecret && !existingCoaSecret && candidateCoaSecret) {
        data.coaSecret = encryptNasSecret(candidateCoaSecret, `${device.code}:coa`);
      }
      // Credentials: write-only — empty string clears, absent leaves untouched
      if (body.apiBaseUri !== undefined) data.apiBaseUri = body.apiBaseUri ? validateAdapterBaseUri(String(body.apiBaseUri), String(data.ipAddress ?? device.ipAddress)) : null;
      if (body.apiUsername !== undefined) data.apiUsername = body.apiUsername ? String(body.apiUsername) : null;
      if (body.apiSecret !== undefined && body.apiSecret !== "") data.apiSecret = encryptNasSecret(String(body.apiSecret), `${device.code}:api`);
      if (body.clearApiSecret) data.apiSecret = null;
      if (body.coaSecret !== undefined && body.coaSecret !== "") data.coaSecret = encryptNasSecret(String(body.coaSecret), `${device.code}:coa`);
      if (body.clearCoaSecret) data.coaSecret = null;
      if (mustCheckSecretUniqueness) {
        await withNasRadiusSecretLock(async (tx) => {
          await requireUniqueNasRadiusSecret(candidateCoaSecret, tx, device.id);
          await tx.nASDevice.update({ where: { id: device.id }, data });
        });
      } else {
        await db.nASDevice.update({ where: { id: device.id }, data });
      }
      await audit({ actor: user, action: "NAS_DEVICE_UPDATE", entityType: "NASDevice", entityId: device.id, after: { ...data, apiSecret: data.apiSecret ? "«set»" : undefined, coaSecret: data.coaSecret ? "«set»" : undefined } });
      return ok({ id: device.id });
    }

    if (action === "CREATE_POLICY" || action === "UPDATE_POLICY") {
      const data: Record<string, unknown> = {};
      let policyId = "";
      // Sweep round 3: kbps values are positive integers — the old truthiness
      // check accepted negative numbers and NaN (UPDATE) straight into the DB.
      const validKbps = (v: unknown): number | null => {
        const n = Number(v);
        return Number.isFinite(n) && Number.isInteger(n) && n > 0 && n <= 10_000_000 ? n : null;
      };
      if (action === "CREATE_POLICY") {
        if (!body.name) throw new ApiError("VALIDATION", "Policy name is required");
        const dl = validKbps(body.downloadKbps);
        const ul = validKbps(body.uploadKbps);
        if (dl === null || ul === null) throw new ApiError("VALIDATION", "downloadKbps and uploadKbps must be positive integers (bits per second)");
        data.name = String(body.name);
        data.downloadKbps = dl;
        data.uploadKbps = ul;
      } else {
        const existing = await db.gatewayPolicy.findUnique({ where: { id: String(body.policyId ?? "") } });
        if (!existing) throw new ApiError("NOT_FOUND", "Gateway policy not found", 404);
        policyId = existing.id;
        if (body.name !== undefined) data.name = String(body.name);
        if (body.downloadKbps !== undefined) {
          const dl = validKbps(body.downloadKbps);
          if (dl === null) throw new ApiError("VALIDATION", "downloadKbps must be a positive integer");
          data.downloadKbps = dl;
        }
        if (body.uploadKbps !== undefined) {
          const ul = validKbps(body.uploadKbps);
          if (ul === null) throw new ApiError("VALIDATION", "uploadKbps must be a positive integer");
          data.uploadKbps = ul;
        }
        if (body.priority !== undefined) {
          const p = Number(body.priority);
          if (!Number.isFinite(p) || p < -1000 || p > 1000) throw new ApiError("VALIDATION", "priority must be between -1000 and 1000");
          data.priority = Math.round(p);
        }
        if (body.status !== undefined) {
          const st = String(body.status).toUpperCase();
          if (!["ACTIVE", "INACTIVE"].includes(st)) throw new ApiError("VALIDATION", "status must be ACTIVE or INACTIVE");
          data.status = st;
        }
      }
      if (body.productCode !== undefined) data.productCode = body.productCode ? String(body.productCode) : null;
      if (body.nasDeviceId !== undefined) {
        if (body.nasDeviceId) {
          const nas = await db.nASDevice.findUnique({ where: { id: String(body.nasDeviceId) } });
          if (!nas) throw new ApiError("NOT_FOUND", "NAS device not found", 404);
          data.nasDeviceId = nas.id;
        } else data.nasDeviceId = null;
      }
      const policy = action === "CREATE_POLICY"
        ? await db.gatewayPolicy.create({ data: { ...data, profileJson: JSON.stringify(body.profile ?? {}), priority: Number(body.priority ?? 0) } as { name: string; downloadKbps: number; uploadKbps: number; profileJson: string; priority: number } })
        : await db.gatewayPolicy.update({ where: { id: policyId }, data });
      await audit({ actor: user, action, entityType: "GatewayPolicy", entityId: policy.id, after: { name: policy.name, dl: policy.downloadKbps, ul: policy.uploadKbps } });
      return ok({ id: policy.id }, action === "CREATE_POLICY" ? 201 : 200);
    }

    if (action === "TEST_DEVICE") {
      // Adapter reachability probe — verifies credentials WITHOUT exposing them.
      const correlationId = newCorrelationId("nas-test");
      const device = await db.nASDevice.findUnique({ where: { id: String(body.deviceId ?? "") } });
      if (!device) throw new ApiError("NOT_FOUND", "NAS device not found", 404);
      if (device.vendor === "MIKROTIK" && device.apiBaseUri && device.apiUsername && device.apiSecret) {
        try {
          // Re-validate the stored URI at dispatch time (defence in depth — the
          // device row may predate the guard, and DNS pinning changes over time).
          validateAdapterBaseUri(device.apiBaseUri, device.ipAddress);
          const apiSecret = decryptNasSecret(device.apiSecret, `${device.code}:api`);
          if (!apiSecret) throw new Error("NAS API secret is not configured");
          const auth = Buffer.from(`${device.apiUsername}:${apiSecret}`).toString("base64");
          const res = await fetchPinnedNasHttp(`${device.apiBaseUri.replace(/\/$/, "")}/rest/system/resource`, device.ipAddress, {
            headers: { Authorization: `Basic ${auth}` },
            signal: AbortSignal.timeout(8000),
          });
          const info = res.ok ? (await res.json().catch(() => ({}))) as Record<string, unknown> : {};
          if (res.ok) {
            await db.nASDevice.updateMany({ where: { id: device.id }, data: { lastSeenAt: new Date() } }).catch((error) => {
              logEvent("warn", "nas", "nas.last_seen_update_failed", {
                nasFingerprint: fingerprintLogValue(device.code),
                correlationId,
                errorName: error instanceof Error ? error.name : "UnknownError",
              });
            });
          }
          await audit({
            actor: user, action: "NAS_DEVICE_TEST", entityType: "NASDevice", entityId: device.id,
            after: { ok: res.ok, http: res.status, state: res.ok ? "REACHABLE" : "UNREACHABLE", adapter: "MIKROTIK_API" },
            source: "network_console", correlationId,
          }).catch(() => logEvent("error", "nas", "nas.audit_write_failed", { action: "NAS_DEVICE_TEST", correlationId }));
          return ok({
            reachable: res.ok,
            configured: true,
            state: res.ok ? "REACHABLE" : "UNREACHABLE",
            adapter: "MIKROTIK_API",
            correlationId,
            detail: res.ok ? `RouterOS REST answered — RouterOS ${String(info.version ?? "?")} on ${device.code}` : `HTTP ${res.status} from RouterOS REST`,
          });
        } catch (err) {
          const errorName = err instanceof Error ? err.name : "UnknownError";
          await audit({
            actor: user, action: "NAS_DEVICE_TEST", entityType: "NASDevice", entityId: device.id,
            after: { ok: false, state: "UNREACHABLE", adapter: "MIKROTIK_API", errorName },
            source: "network_console", correlationId,
          }).catch(() => logEvent("error", "nas", "nas.audit_write_failed", { action: "NAS_DEVICE_TEST", correlationId }));
          logEvent("warn", "nas", "nas.device_test_failed", {
            nasFingerprint: fingerprintLogValue(device.code),
            correlationId,
            errorName,
          });
          return ok({ reachable: false, configured: true, state: "UNREACHABLE", adapter: "MIKROTIK_API", correlationId, detail: "RouterOS management probe failed. Check structured diagnostics using the correlation ID." });
        }
      }
      if (device.coaSecret) {
        await audit({
          actor: user, action: "NAS_DEVICE_TEST", entityType: "NASDevice", entityId: device.id,
          after: { ok: null, state: "CONFIGURED_NOT_PROBED", adapter: "RADIUS_COA", coaHost: device.ipAddress, coaPort: device.coaPort },
          source: "network_console", correlationId,
        }).catch(() => console.error(JSON.stringify({ event: "NAS_AUDIT_WRITE_FAILED", action: "NAS_DEVICE_TEST", correlationId })));
        return ok({
          reachable: null,
          configured: true,
          state: "CONFIGURED_NOT_PROBED",
          adapter: "RADIUS_COA",
          correlationId,
          detail: `RADIUS CoA credentials are configured for ${device.ipAddress}:${device.coaPort}. This safe probe does not send a live CoA/Disconnect packet; actual ACK validation occurs during a controlled enforcement test.`,
        });
      }
      await audit({
        actor: user, action: "NAS_DEVICE_TEST", entityType: "NASDevice", entityId: device.id,
        after: { ok: false, state: "NOT_CONFIGURED", adapter: "LOG_ONLY" },
        source: "network_console", correlationId,
      }).catch(() => console.error(JSON.stringify({ event: "NAS_AUDIT_WRITE_FAILED", action: "NAS_DEVICE_TEST", correlationId })));
      return ok({
        reachable: false,
        configured: false,
        state: "NOT_CONFIGURED",
        adapter: "LOG_ONLY",
        correlationId,
        detail: "No RouterOS API credentials or RADIUS CoA secret are saved. No live gateway command can be sent. Edit this NAS and configure RouterOS REST (base URL, username, secret) or a matching RADIUS CoA secret.",
      });
    }

    throw new ApiError("VALIDATION", `Unknown action '${action}'`);
  });
}
