// Gateway adapter layer — BR-024/BR-025, TAD §11.
// Enforcement must happen at the gateway; a database update alone is not
// enforcement (BR-023). This module DISPATCHES real commands to the NAS and
// records the outcome in EnforcementLog with the honest adapter tag and status:
//   • MIKROTIK_API — RouterOS 7 REST API (apiBaseUri + apiUsername/apiSecret on the NASDevice)
//   • RADIUS_COA   — RADIUS Change-of-Authorization UDP packet (coaSecret + coaPort)
//   • OPNSENSE_API — reserved tag; OPNsense is driven via its RADIUS CoA daemon
// Missing adapter credentials are a hard failure. A log row is not proof that
// the NAS enforced anything; lab verification must configure a real simulator.
import { db } from "@/lib/db";
import { safeEnforcementErrorClass } from "@/lib/enforcement-errors";
import { newCorrelationId } from "@/lib/audit";
import { buildSocialRuleset, socialRuleComment } from "@/lib/social-bundles";
import { fetchPinnedNasHttp } from "@/lib/pinned-http";
import { decryptNasSecret } from "@/lib/nas-credentials";
import { fingerprintLogValue, logEvent } from "@/lib/observability";

export type RouterOsDisconnectTarget =
  | { kind: "PPPOE_USERNAME"; value: string }
  | { kind: "HOTSPOT_USERNAME"; value: string }
  | { kind: "HOTSPOT_MAC"; value: string };

export type EnforcementDispatch = {
  subscriptionId?: string;
  nasDeviceId?: string | null;
  operation: "PROVISION" | "COA_SPEED_CHANGE" | "DISCONNECT" | "QUOTA_APPLY" | "SOCIAL_SCOPE_APPLY" | "SOCIAL_SCOPE_REMOVE";
  adapter: string;
  detail?: string;
  /** Target speeds for COA_SPEED_CHANGE / PROVISION (kbps) — rendered into Mikrotik-Rate-Limit. */
  downloadKbps?: number | null;
  uploadKbps?: number | null;
  /** Network/service identity used for speed/profile changes. */
  networkIdentity?: string | null;
  /** Required for RouterOS REST disconnects; prevents cross-service identity guessing. */
  disconnectTarget?: RouterOsDisconnectTarget;
  /** Required for PROVISION so HotSpot sessions are never mistaken for PPP secrets/queues. */
  serviceType?: string;
  /** Original NAS Acct-Session-Id for a live RADIUS session (CoA/Disconnect). */
  acctSessionId?: string | null;
  /** RADIUS User-Name (voucher code or PPP username) for a live session. */
  radiusUserName?: string | null;
  /** Legacy explicit Acct-Session-Id field; retained for existing callers. */
  sessionKey?: string | null;
  /** SOCIAL_SCOPE_*: the app-set-bound address list and its app keys. */
  socialListName?: string;
  socialApps?: string[];
  /** Links the attempt to the calling API request or durable worker job. */
  correlationId?: string;
  /** Durable worker retry number (1-based); direct calls default to 1. */
  attemptNumber?: number;
};

// ---------------------------------------------------------------- RADIUS CoA (RFC 5176)
import { createSocket, type RemoteInfo } from "node:dgram";
import { isIP } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { clampAttrValue, coaAckAuthenticatorValid, coaResponsePeerMatches, COA_ACK, COA_NAK, DISCONNECT_ACK, DISCONNECT_NAK } from "@/lib/coa";

/**
 * Build a CoA-Request (43) or Disconnect-Request (40) packet with
 * Message-Authenticator (HMAC-MD5). Attributes: User-Name (session identity),
 * Mikrotik-Rate-Limit (VSA 14988.8, CoA only), Acct-Session-Id when known.
 * RFC 5176: killing a session is a Disconnect-Request — a CoA-Request cannot
 * be answered with the Disconnect-ACK a NAS actually sends (found wiring the
 * physical bench NAS, §23). Returns the wire bytes.
 */
function buildCoaPacket(code: 40 | 43, secret: string, attrs: { name: string; type: number; value: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const a of attrs) {
    // Clamp to the RFC wire limit — a >253-byte value wraps the 1-byte length
    // field and ships a malformed packet the NAS NAKs forever (adversarial sweep).
    const value = clampAttrValue(a.value);
    parts.push(Buffer.from([a.type, 2 + value.length]), value);
  }
  // VSA encoding handled by callers pushing pre-encoded TLVs (type 26)
  const attrBytes = Buffer.concat(parts);

  // Message-Authenticator (type 80, len 18) — HMAC-MD5 over packet with field zeroed
  const maAttr = Buffer.from([80, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const authenticator = randomBytes(16); // Request Authenticator for CoA/Disconnect
  // Wire header is 4 bytes: code + identifier + 2-byte length — the previous
  // 2-byte head made writeUInt16BE clobber authenticator[0:2] (truncated Request
  // Authenticator, first attribute header eaten — no RFC 5176 NAS could parse
  // the packet; found wiring the physical bench NAS, §23).
  const head = Buffer.from([code, 0, 0, 0]); // code, identifier, length placeholder
  const withMa = Buffer.concat([head, authenticator, attrBytes, maAttr]);
  withMa.writeUInt16BE(withMa.length, 2);
  const mac = createHmac("md5", secret).update(withMa).digest();
  // The HMAC must land IN the shipped packet — the previous maAttr.set() wrote
  // into a detached buffer, so the wire carried an all-zero Message-Authenticator.
  withMa.set(mac, withMa.length - 16);
  return withMa;
}

function attrStr(type: number, value: string): { name: string; type: number; value: Buffer } {
  return { name: `attr-${type}`, type, value: Buffer.from(value.slice(0, 253), "ascii") };
}

/** MikroTik VSA 14988.8 rate is rx/tx from the NAS perspective: client upload/download. */
function vsaMikrotikRateLimit(dlKbps: number, ulKbps: number): { name: string; type: number; value: Buffer } {
  const rate = `${ulKbps}/${dlKbps}`.slice(0, 240); // keep the inner TLV inside the 253-byte value limit
  const inner = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x3a, 0x8c]), // vendor id 14988 (Mikrotik IANA enterprise number); the old 0x3a6c/0x3a7c bytes shipped vendor 14956/14972, which RouterOS silently ignores (found wiring the bench NAS, §23)
    Buffer.from([8, 2 + Buffer.byteLength(rate)]), // attr 8, len
    Buffer.from(rate, "ascii"),
  ]);
  return { name: "vsa-26", type: 26, value: inner };
}

function coaHostFromNasAddress(raw: string): string {
  const value = raw.trim();
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(value);
  if (withPort) {
    if (isIP(withPort[1]) !== 4) throw new Error("NAS CoA host is not a valid IPv4 address");
    const port = Number(withPort[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("NAS IP address contains an invalid port suffix");
    return withPort[1];
  }
  if (isIP(value) !== 4) throw new Error("NAS CoA requires an IPv4 address; IPv6 and hostnames are not supported");
  return value;
}

/**
 * Send a CoA-Request (43) or Disconnect-Request (40) to the NAS and await the
 * matching validated ACK (44 for CoA, 41 for Disconnect). Throws on NAK/timeout
 * so the caller records a FAILED enforcement row (BR-037: failures reconciled).
 * Response Authenticators are validated per RFC 5176 §4.2 — unauthenticated
 * datagrams (spoofed ACKs) are ignored, never accepted as enforcement receipts
 * (adversarial sweep finding).
 */
function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function assertMikrotikCoaSecretShape(vendor: string, coaSecret: string): void {
  // The encrypted NAS row is the source of truth for both FreeRADIUS client
  // authentication and RouterOS incoming CoA. Per-NAS secrets are independent;
  // a global NAS_RADIUS_SECRET would unnecessarily couple every MikroTik.
  if (vendor === "MIKROTIK" && !/^[0-9a-fA-F]{64}$/.test(coaSecret)) {
    throw new Error("MikroTik RADIUS/CoA shared secret must be 64 hexadecimal characters");
  }
}

type CoaLogContext = { correlationId: string; operation: string; nasFingerprint: string | null };

/** Logging is deliberately best-effort: observability must never change NAS enforcement outcomes. */
function emitCoaEvent(level: "debug" | "info" | "warn" | "error", event: string, data: Record<string, unknown>): void {
  try { logEvent(level, "radius", event, data); } catch { /* never mask the NAS result */ }
}

function sendCoa(
  nasIp: string,
  port: number,
  secret: string,
  packet: Buffer,
  expectAck: number,
  expectNak: number,
  timeoutMs = 5000,
  context?: CoaLogContext,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let invalidPeerResponses = 0;
    let invalidAuthenticatorResponses = 0;
    const eventContext = context ?? { correlationId: "unavailable", operation: "UNKNOWN", nasFingerprint: fingerprintLogValue(nasIp) };
    emitCoaEvent("info", "radius.coa.request_started", {
      ...eventContext, requestCode: packet[0], expectedAckCode: expectAck, expectedNakCode: expectNak,
      timeoutMs,
    });
    const sock = createSocket("udp4");
    const requestAuth = packet.subarray(4, 20); // Request Authenticator we sent
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* already closed */ }
      emitCoaEvent("warn", "radius.coa.response_timeout", {
        ...eventContext, durationMs: Date.now() - startedAt, timeoutMs,
        invalidPeerResponses, invalidAuthenticatorResponses,
      });
      reject(new Error(`CoA timeout after ${timeoutMs}ms — no validated ACK from ${nasIp}:${port}`));
    }, timeoutMs);
    sock.on("message", (msg: Buffer, rinfo: RemoteInfo) => {
      if (msg.length >= 1 && (msg[0] === expectAck || msg[0] === expectNak)) {
        // RFC 5176: validate the Response Authenticator before trusting ACK/NAK.
        // Spoofed or corrupt datagrams are silently ignored — keep listening for
        // the genuine reply until the timeout closes the window.
        if (!coaResponsePeerMatches(nasIp, rinfo.address)) {
          invalidPeerResponses++;
          return;
        }
        if (!coaAckAuthenticatorValid(msg, requestAuth, secret, packet[1])) {
          invalidAuthenticatorResponses++;
          return;
        }
        clearTimeout(timer);
        try { sock.close(); } catch { /* already closed */ }
        const durationMs = Date.now() - startedAt;
        if (msg[0] === expectAck) {
          emitCoaEvent("info", "radius.coa.ack_validated", {
            ...eventContext, responseCode: msg[0], durationMs,
            invalidPeerResponses, invalidAuthenticatorResponses,
          });
          resolve(); // CoA-ACK / Disconnect-ACK
        } else {
          emitCoaEvent("warn", "radius.coa.nak_validated", {
            ...eventContext, responseCode: msg[0], durationMs,
            invalidPeerResponses, invalidAuthenticatorResponses,
          });
          reject(new Error(`CoA-NAK from NAS (code ${msg[0]}, authenticator verified) — attributes not applied`));
        }
      }
      // other codes: ignore and keep listening
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      try { sock.close(); } catch { /* already closed */ }
      emitCoaEvent("error", "radius.coa.transport_failed", {
        ...eventContext, durationMs: Date.now() - startedAt,
        errorName: err instanceof Error ? err.name : "unknown",
      });
      reject(err);
    });
    sock.send(packet, port, nasIp, (err) => {
      if (err) {
        clearTimeout(timer);
        try { sock.close(); } catch { /* already closed */ }
        emitCoaEvent("error", "radius.coa.transport_failed", {
          ...eventContext, durationMs: Date.now() - startedAt,
          errorName: err instanceof Error ? err.name : "unknown",
        });
        reject(err);
      }
    });
  });
}

// ---------------------------------------------------------------- Mikrotik REST
type MikrotikRecord = { ".id"?: string; id?: string; name?: string; "rate-limit"?: string; [k: string]: unknown };

// RouterOS record IDs commonly look like "*1". Its REST server does not decode
// "%2A", so validate the ID and preserve the literal asterisk in path segments.
function routerOsRecordPathId(raw: unknown): string {
  if (typeof raw !== "string" || !/^(?:\*[A-Za-z0-9_-]+|[A-Za-z0-9_-]+)$/.test(raw)) {
    throw new Error("RouterOS returned an invalid record ID");
  }
  return raw;
}

function routerOsRecordId(record: MikrotikRecord): string {
  // RouterOS REST exposes the console record identifier as ".id". The plain
  // "id" fallback keeps older local fixtures readable, but production prefers ".id".
  return routerOsRecordPathId(record[".id"] ?? record.id);
}

async function mikrotikFetch(
  device: { code: string; apiBaseUri: string | null; apiUsername: string | null; apiSecret: string | null; ipAddress: string },
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  if (!device.apiBaseUri || !device.apiUsername || !device.apiSecret) {
    throw new Error("MikroTik REST API not configured on this NAS device");
  }

  const method = (init?.method ?? "GET").toUpperCase();
  const apiSecret = decryptNasSecret(device.apiSecret, `${device.code}:api`);
  if (!apiSecret) throw new Error("MikroTik API secret is not configured");
  const auth = Buffer.from(`${device.apiUsername}:${apiSecret}`).toString("base64");
  let base: URL;
  try {
    base = new URL(device.apiBaseUri);
  } catch {
    throw new Error("MikroTik API base URI is not a valid absolute URL");
  }
  const testLoopbackHttp = process.env.NODE_ENV !== "production" &&
    process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS === "1" &&
    base.protocol === "http:" && base.hostname === "127.0.0.1";
  if ((base.protocol !== "https:" && !testLoopbackHttp) || base.username || base.password ||
      base.pathname !== "/" || base.search || base.hash || isIP(base.hostname) !== 4 ||
      base.hostname !== device.ipAddress) {
    throw new Error("MikroTik API base URI must be an HTTPS origin without credentials, path, query or fragment (HTTP is permitted only for the explicit local simulator)");
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("MikroTik REST path must be a single-origin absolute path");
  }
  const url = new URL(path, base.origin).toString();
  const headers = new Headers(init?.headers);
  // Credentials are authoritative and cannot be replaced by a caller-supplied header.
  headers.set("Authorization", `Basic ${auth}`);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  // Only GET is retried. Never replay POST/PATCH/DELETE after an ambiguous
  // transport failure: the NAS may already have applied the mutation.
  const maxAttempts = method === "GET" ? 2 : 1;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const requestInit: RequestInit = {
        ...init,
        headers,
        signal: AbortSignal.timeout(8000),
        cache: "no-store",
        redirect: "manual",
      };
      // The explicit loopback simulator is not a public NAS target. Use the
      // runtime fetch implementation for that isolated HTTP test endpoint;
      // NAS transport pins the socket to the exact IP registered on the NAS
      // row. Private RFC1918 addresses are allowed only for that exact literal;
      // no DNS, redirects or alternate internal targets are accepted.
      const res = await fetchPinnedNasHttp(url, device.ipAddress, requestInit);

      let body: unknown = null;
      const raw = await res.text();
      if (raw) {
        try { body = JSON.parse(raw); }
        catch { body = raw.slice(0, 500); }
      }

      if (!res.ok) {
        // RouterOS error bodies are not trusted for logging: some firmware
        // versions echo request fields. Keep the status/path, never the body.
        throw new Error(`RouterOS REST ${method} ${path} failed HTTP ${res.status}`);
      }

      return { ok: true, status: res.status, body };
    } catch (err) {
      lastErr = err;
      // HTTP responses are authoritative. Do not retry them.
      if (err instanceof Error && /^RouterOS REST .* failed HTTP /.test(err.message)) throw err;
      if (attempt === maxAttempts) break;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("MikroTik REST call failed");
}


async function mikrotikApplySpeed(
  device: Parameters<typeof mikrotikFetch>[0],
  identity: string,
  dlKbps: number,
  ulKbps: number,
): Promise<string> {
  if (!identity.trim()) throw new Error("Speed enforcement requires a network identity");
  if (!Number.isSafeInteger(dlKbps) || !Number.isSafeInteger(ulKbps) ||
      dlKbps <= 0 || ulKbps <= 0 || dlKbps > 10_000_000 || ulKbps > 10_000_000) {
    throw new Error("Speed enforcement requires positive integer download/upload kbps (maximum 10,000,000 each)");
  }

  const rateLimit = `${ulKbps}k/${dlKbps}k`;

  const found = await mikrotikFetch(
    device,
    `/rest/ppp/secret?name=${encodeURIComponent(identity)}`,
  );
  const rows = Array.isArray(found.body) ? found.body as MikrotikRecord[] : [];

  if (rows.length > 1) throw new Error(`RouterOS returned multiple PPP secrets named "${identity}"; refusing ambiguous speed update`);
  if (rows.length === 1) {
    const target = rows[0];
    if (target.name !== identity) throw new Error("RouterOS PPP secret lookup returned a different identity");
    const targetId = routerOsRecordId(target);

    await mikrotikFetch(device, `/rest/ppp/secret/${targetId}`, {
      method: "PATCH",
      body: JSON.stringify({ "rate-limit": rateLimit }),
    });

    const verify = await mikrotikFetch(
      device,
      `/rest/ppp/secret?name=${encodeURIComponent(identity)}`,
    );
    const verified = Array.isArray(verify.body) ? verify.body as MikrotikRecord[] : [];
    if (!verified.some(row => routerOsRecordId(row) === targetId && row.name === identity && row["rate-limit"] === rateLimit)) {
      throw new Error(`RouterOS did not confirm PPP rate-limit ${rateLimit} for ${identity}`);
    }
    return `PPP secret ${identity} rate-limit verified as ${rateLimit} via RouterOS REST`;
  }

  const q = await mikrotikFetch(
    device,
    `/rest/queue/simple?name=${encodeURIComponent(identity)}`,
  );
  const qrows = Array.isArray(q.body) ? q.body as MikrotikRecord[] : [];

  if (qrows.length > 1) throw new Error(`RouterOS returned multiple simple queues named "${identity}"; refusing ambiguous speed update`);
  if (qrows.length === 1) {
    const target = qrows[0];
    if (target.name !== identity) throw new Error("RouterOS queue lookup returned a different identity");
    const targetId = routerOsRecordId(target);

    const maxDown = dlKbps * 1000;
    const maxUp = ulKbps * 1000;
    if (!Number.isSafeInteger(maxDown) || !Number.isSafeInteger(maxUp)) {
      throw new Error("Queue max-limit exceeds the safe integer range");
    }
    const maxLimit = `${maxUp}/${maxDown}`;
    await mikrotikFetch(device, `/rest/queue/simple/${targetId}`, {
      method: "PATCH",
      body: JSON.stringify({ "max-limit": maxLimit }),
    });

    const verify = await mikrotikFetch(
      device,
      `/rest/queue/simple?name=${encodeURIComponent(identity)}`,
    );
    const verified = Array.isArray(verify.body) ? verify.body as MikrotikRecord[] : [];
    if (!verified.some(row => routerOsRecordId(row) === targetId && row.name === identity && row["max-limit"] === maxLimit)) {
      throw new Error(`RouterOS did not confirm queue max-limit ${maxLimit} for ${identity}`);
    }
    return `Queue ${identity} max-limit verified as ${maxLimit} via RouterOS REST`;
  }

  throw new Error(`RouterOS has no PPP secret or queue named "${identity}"`);
}

function normalizeRouterOsMac(value: string): string | null {
  const normalized = value.trim().replace(/-/g, ":").toUpperCase();
  return /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(normalized) ? normalized : null;
}

async function mikrotikDisconnect(
  device: Parameters<typeof mikrotikFetch>[0],
  target: RouterOsDisconnectTarget,
): Promise<string> {
  const identity = target.value.trim();
  if (!identity || identity.length > 253) throw new Error("Disconnect target must be a non-empty identity of at most 253 characters");

  let path: string;
  let field: string;
  let expectedValue = identity;
  switch (target.kind) {
    case "PPPOE_USERNAME":
      path = `/rest/ppp/active?name=${encodeURIComponent(identity)}`;
      field = "name";
      break;
    case "HOTSPOT_USERNAME":
      path = `/rest/ip/hotspot/active?user=${encodeURIComponent(identity)}`;
      field = "user";
      break;
    case "HOTSPOT_MAC": {
      const mac = normalizeRouterOsMac(identity);
      if (!mac) throw new Error("HotSpot MAC disconnect requires a valid MAC address");
      expectedValue = mac;
      path = `/rest/ip/hotspot/active?mac-address=${encodeURIComponent(mac)}`;
      field = "mac-address";
      break;
    }
    default:
      throw new Error("Unsupported RouterOS disconnect target");
  }

  const readMatching = async (): Promise<MikrotikRecord[]> => {
    const response = await mikrotikFetch(device, path);
    if (!Array.isArray(response.body)) throw new Error("RouterOS returned an invalid active-session response");
    const rows = response.body as MikrotikRecord[];
    const normalize = (value: unknown) => target.kind === "HOTSPOT_MAC"
      ? normalizeRouterOsMac(String(value ?? ""))
      : String(value ?? "");
    if (rows.some(row => normalize(row[field]) !== expectedValue)) {
      throw new Error(`RouterOS returned a row that does not match the requested ${target.kind} identity`);
    }
    return rows;
  };

  const before = await readMatching();
  for (const row of before) {
    const rowId = routerOsRecordId(row);
    const resource = target.kind === "PPPOE_USERNAME" ? "/rest/ppp/active" : "/rest/ip/hotspot/active";
    await mikrotikFetch(device, `${resource}/${rowId}`, { method: "DELETE" });
  }

  // Verify only the exact service/identity queried. Do not infer that an empty
  // PPP table proves a HotSpot MAC was disconnected (or vice versa).
  const after = await readMatching();
  if (after.length) {
    throw new Error(`RouterOS disconnect not confirmed for ${target.kind} ${identity}: ${after.length} matching session(s) remain`);
  }
  return `Verified ${target.kind} disconnect for ${identity} via RouterOS REST (removed ${before.length})`;
}

// ---------------------------------------------------------------- SOCIAL bundle rulesets
// App-scoped social bundles enforce their app scope with a MANAGED firewall
// ruleset per app-set-bound address list (src/lib/social-bundles.ts): DNS/NTP
// accepted, QUIC dropped (SNI is only visible on TCP TLS), per-app tls-host
// accepts, catch-all drop. Rules are tagged with a stable comment so the push
// is value-idempotent (same rules → no writes) and removable in one sweep.
function socialRuleSignature(r: {
  chain?: string;
  action: string;
  srcAddressList: string;
  protocol?: string;
  dstPort?: string;
  tlsHost?: string;
  disabled?: unknown;
}): string {
  const disabled = String(r.disabled ?? "false").toLowerCase() === "true";
  return [r.chain ?? "forward", r.action, r.srcAddressList, r.protocol ?? "", r.dstPort ?? "", r.tlsHost ?? "", String(disabled)].join("|");
}

function socialRuleFromRecord(r: MikrotikRecord): string {
  return socialRuleSignature({
    chain: String(r.chain ?? ""),
    action: String(r.action ?? ""),
    srcAddressList: String(r["src-address-list"] ?? ""),
    protocol: r.protocol ? String(r.protocol).toLowerCase() : undefined,
    dstPort: r["dst-port"] != null ? String(r["dst-port"]) : undefined,
    tlsHost: r["tls-host"] != null ? String(r["tls-host"]) : undefined,
    disabled: r.disabled,
  });
}

async function readSocialRules(device: Parameters<typeof mikrotikFetch>[0], comment: string): Promise<MikrotikRecord[]> {
  const found = await mikrotikFetch(device, `/rest/ip/firewall/filter?comment=${encodeURIComponent(comment)}`);
  if (!Array.isArray(found.body)) throw new Error("RouterOS returned an invalid firewall-filter response");
  const rows = found.body as MikrotikRecord[];
  if (rows.some(row => row.comment !== comment)) {
    throw new Error("RouterOS comment filter returned an unmanaged firewall row; refusing mutation");
  }
  return rows;
}

async function readAllFirewallRules(device: Parameters<typeof mikrotikFetch>[0]): Promise<MikrotikRecord[]> {
  const found = await mikrotikFetch(device, "/rest/ip/firewall/filter");
  if (!Array.isArray(found.body)) throw new Error("RouterOS returned an invalid firewall-filter table");
  return found.body as MikrotikRecord[];
}

function firstForwardRule(rows: MikrotikRecord[]): MikrotikRecord | undefined {
  return rows.find(row => String(row.chain ?? "").toLowerCase() === "forward");
}

async function mikrotikEnsureSocialRuleset(device: Parameters<typeof mikrotikFetch>[0], listName: string, appScope: string[]): Promise<string> {
  const { rules } = buildSocialRuleset(appScope as never);
  const comment = socialRuleComment(listName);
  const expected = rules.map(r => socialRuleSignature(r));
  let rows = await readSocialRules(device, comment);
  let current = rows.map(socialRuleFromRecord);
  let allRows = await readAllFirewallRules(device);
  let firstForward = firstForwardRule(allRows);
  let firstManagedIndex = allRows.findIndex(row => row.comment === comment);
  let firstForwardIndex = firstForward ? allRows.indexOf(firstForward) : -1;
  let managedAtForwardHead = firstForwardIndex >= 0 && firstManagedIndex === firstForwardIndex;

  if (rows.length === expected.length && expected.every((sig, i) => sig === current[i]) && managedAtForwardHead) {
    return `Social ruleset ${listName} already verified at the start of the forward chain (${rules.length} rules) via RouterOS REST`;
  }

  // Establish a catch-all drop before modifying an absent or previously
  // partial ruleset. It is anchored before the first forward-chain rule, not
  // merely before the old managed rows, so default accept/fasttrack rules
  // cannot bypass the social policy during replacement.
  const catchAllSignature = expected[expected.length - 1];
  if (!current.includes(catchAllSignature)) {
    const catchAll = rules[rules.length - 1];
    const payload: Record<string, string> = {
      chain: catchAll.chain,
      action: catchAll.action,
      "src-address-list": catchAll.srcAddressList,
      comment: catchAll.comment,
    };
    if (firstForward) payload["place-before"] = routerOsRecordId(firstForward);
    await mikrotikFetch(device, "/rest/ip/firewall/filter", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    rows = await readSocialRules(device, comment);
    current = rows.map(socialRuleFromRecord);
    allRows = await readAllFirewallRules(device);
    firstForward = firstForwardRule(allRows);
    firstManagedIndex = allRows.findIndex(row => row.comment === comment);
    firstForwardIndex = firstForward ? allRows.indexOf(firstForward) : -1;
    managedAtForwardHead = firstForwardIndex >= 0 && firstManagedIndex === firstForwardIndex;
    if (!current.includes(catchAllSignature) || !managedAtForwardHead) {
      throw new Error(`RouterOS did not confirm the fail-closed catch-all at the forward-chain head for ${listName}`);
    }
  }

  // If the current managed set is already at the forward-chain head, resume a
  // partial staged prefix. Otherwise build a complete replacement before the
  // first forward rule; the old rules remain in place until read-back passes.
  let prefixLength = 0;
  if (managedAtForwardHead) {
    while (prefixLength < Math.min(current.length, expected.length) && current[prefixLength] === expected[prefixLength]) {
      prefixLength++;
    }
  }
  const anchor = managedAtForwardHead
    ? rows[prefixLength]
    : firstForward;
  const anchorId = anchor ? routerOsRecordId(anchor) : undefined;
  for (let i = prefixLength; i < rules.length; i++) {
    const rule = rules[i];
    const payload: Record<string, string> = {
      chain: rule.chain,
      action: rule.action,
      "src-address-list": rule.srcAddressList,
      ...(rule.protocol ? { protocol: rule.protocol } : {}),
      ...(rule.dstPort ? { "dst-port": rule.dstPort } : {}),
      ...(rule.tlsHost ? { "tls-host": rule.tlsHost } : {}),
      comment: rule.comment,
    };
    if (anchorId) payload["place-before"] = anchorId;
    await mikrotikFetch(device, "/rest/ip/firewall/filter", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  }

  rows = await readSocialRules(device, comment);
  current = rows.map(socialRuleFromRecord);
  if (rows.length < expected.length || !expected.every((sig, i) => current[i] === sig)) {
    throw new Error(`RouterOS did not verify the complete staged social ruleset ${listName}; existing rules were retained`);
  }

  // The first expected.length rows are now a complete, ordered, active set.
  // Removing the old suffix is safe: the replacement is already enforcing.
  for (const row of rows.slice(expected.length)) {
    const rowId = routerOsRecordId(row);
    await mikrotikFetch(device, `/rest/ip/firewall/filter/${rowId}`, { method: "DELETE" });
  }

  const finalRows = await readSocialRules(device, comment);
  const finalSignatures = finalRows.map(socialRuleFromRecord);
  allRows = await readAllFirewallRules(device);
  firstForward = firstForwardRule(allRows);
  firstManagedIndex = allRows.findIndex(row => row.comment === comment);
  firstForwardIndex = firstForward ? allRows.indexOf(firstForward) : -1;
  if (finalRows.length !== expected.length || !expected.every((sig, i) => finalSignatures[i] === sig) ||
      firstForwardIndex < 0 || firstManagedIndex !== firstForwardIndex) {
    throw new Error(`RouterOS social ruleset ${listName} failed final read-back/order verification`);
  }
  return `Social ruleset ${listName} staged at the forward-chain head and verified (${rules.length} rules, apps: ${appScope.join("+")}) via RouterOS REST`;
}

async function mikrotikRemoveSocialRuleset(device: Parameters<typeof mikrotikFetch>[0], listName: string): Promise<string> {
  const comment = socialRuleComment(listName);
  const rows = await readSocialRules(device, comment);
  for (const row of rows) {
    const rowId = routerOsRecordId(row);
    await mikrotikFetch(device, `/rest/ip/firewall/filter/${rowId}`, { method: "DELETE" });
  }
  const remaining = await readSocialRules(device, comment);
  if (remaining.length) throw new Error(`RouterOS social ruleset ${listName} removal not confirmed; ${remaining.length} rule(s) remain`);
  return `Social ruleset ${listName} removed and verified (${rows.length} rules) via RouterOS REST`;
}

// ---------------------------------------------------------------- dispatch
export type DispatchOutcome = { status: "SUCCESS" | "FAILED"; adapter: string; detail: string; attempts: number; correlationId?: string; durationMs?: number; logPersisted?: boolean };

/**
 * Attempt real gateway enforcement against the NAS device, then record the
 * outcome in EnforcementLog. Network enforcement failures become FAILED rows
 * (BR-037). The audit write is deliberately outside the catch: if it fails
 * after a NAS action, callers must reconcile rather than blindly replay.
 */

export async function dispatchEnforcement(opts: EnforcementDispatch): Promise<DispatchOutcome> {
  const startedAt = Date.now();
  const suppliedCorrelationId = opts.correlationId?.trim();
  const correlationId = (suppliedCorrelationId || newCorrelationId("gw")).slice(0, 128);
  const requestedAttempt = opts.attemptNumber ?? 1;
  const attemptNumber = Number.isFinite(requestedAttempt) ? Math.max(1, Math.trunc(requestedAttempt)) : 1;
  let outcome: DispatchOutcome = {
    status: "FAILED",
    adapter: "UNCONFIGURED",
    detail: opts.detail ?? opts.operation,
    attempts: attemptNumber,
  };

  try {
    if (!opts.nasDeviceId) {
      throw new Error("No NAS device ID supplied; enforcement was not attempted");
    }

    const device = await db.nASDevice.findUnique({ where: { id: opts.nasDeviceId } });
    if (!device) throw new Error(`NAS device ${opts.nasDeviceId} was not found`);

    const coaSecret = decryptNasSecret(device.coaSecret, `${device.code}:coa`);
    const sessionScoped =
      Boolean(coaSecret) &&
      Boolean(opts.radiusUserName || opts.acctSessionId || opts.sessionKey) &&
      !["PROVISION", "SOCIAL_SCOPE_APPLY", "SOCIAL_SCOPE_REMOVE"].includes(opts.operation);

    if (sessionScoped) {
      assertMikrotikCoaSecretShape(device.vendor, coaSecret!);
      outcome.adapter = "RADIUS_COA";

      const username = opts.radiusUserName;
      const sessionId = opts.acctSessionId ?? opts.sessionKey;
      if (!username || !sessionId) {
        throw new Error("Session-scoped RADIUS enforcement requires both User-Name and Acct-Session-Id");
      }

      const attrs = [attrStr(1, username), attrStr(44, sessionId)];
      const disconnect = opts.operation === "DISCONNECT";

      if (opts.operation === "COA_SPEED_CHANGE" || opts.operation === "QUOTA_APPLY") {
        const dl = opts.downloadKbps ?? 0;
        const ul = opts.uploadKbps ?? 0;
        if (dl <= 0 || ul <= 0) throw new Error("RADIUS speed enforcement requires positive download/upload kbps");
        attrs.push(vsaMikrotikRateLimit(dl, ul));
      } else if (!disconnect) {
        throw new Error(`Unsupported session-scoped RADIUS operation: ${opts.operation}`);
      }

      const packet = buildCoaPacket(disconnect ? 40 : 43, coaSecret!, attrs);
      const coaHost = coaHostFromNasAddress(device.ipAddress);
      if (!Number.isInteger(device.coaPort) || device.coaPort < 1 || device.coaPort > 65535) {
        throw new Error("NAS CoA port must be an integer between 1 and 65535");
      }

      await sendCoa(
        coaHost,
        device.coaPort,
        coaSecret!,
        packet,
        disconnect ? DISCONNECT_ACK : COA_ACK,
        disconnect ? DISCONNECT_NAK : COA_NAK,
        5000,
        { correlationId, operation: opts.operation, nasFingerprint: fingerprintLogValue(device.ipAddress) },
      );

      outcome.status = "SUCCESS";
      outcome.detail = `${opts.detail ?? opts.operation} — ${disconnect ? "Disconnect" : "CoA"}-ACK from ${device.ipAddress}:${device.coaPort}`;

    } else if (
      device.vendor === "MIKROTIK" &&
      device.apiBaseUri &&
      device.apiUsername &&
      device.apiSecret
    ) {
      outcome.adapter = "MIKROTIK_API";

      switch (opts.operation) {
        case "COA_SPEED_CHANGE":
        case "QUOTA_APPLY": {
          outcome.detail = await mikrotikApplySpeed(
            device,
            opts.networkIdentity ?? "",
            opts.downloadKbps ?? 0,
            opts.uploadKbps ?? 0,
          );
          break;
        }
        case "PROVISION": {
          // HotSpot service profiles are delivered by RADIUS Access-Accept.
          // REST PPP-secret/queue provisioning is only valid for PPPoE.
          if (opts.serviceType !== "PPPOE") {
            throw new Error("RouterOS PROVISION is supported only for PPPOE services; HotSpot is provisioned by RADIUS");
          }
          outcome.detail = await mikrotikApplySpeed(
            device,
            opts.networkIdentity ?? "",
            opts.downloadKbps ?? 0,
            opts.uploadKbps ?? 0,
          );
          break;
        }
        case "DISCONNECT": {
          if (!opts.disconnectTarget) {
            throw new Error("RouterOS REST DISCONNECT requires a typed disconnectTarget (PPPOE_USERNAME, HOTSPOT_USERNAME or HOTSPOT_MAC)");
          }
          outcome.detail = await mikrotikDisconnect(device, opts.disconnectTarget);
          break;
        }
        case "SOCIAL_SCOPE_APPLY": {
          if (!opts.socialListName || !opts.socialApps?.length) {
            throw new Error("SOCIAL_SCOPE_APPLY requires a list name and app scope");
          }
          outcome.detail = await mikrotikEnsureSocialRuleset(device, opts.socialListName, opts.socialApps);
          break;
        }
        case "SOCIAL_SCOPE_REMOVE": {
          if (!opts.socialListName) throw new Error("SOCIAL_SCOPE_REMOVE requires a list name");
          outcome.detail = await mikrotikRemoveSocialRuleset(device, opts.socialListName);
          break;
        }
        default:
          throw new Error(`Unsupported RouterOS enforcement operation: ${opts.operation}`);
      }

      outcome.status = "SUCCESS";

    } else if (
      device.coaSecret &&
      !["PROVISION", "SOCIAL_SCOPE_APPLY", "SOCIAL_SCOPE_REMOVE"].includes(opts.operation)
    ) {
      assertMikrotikCoaSecretShape(device.vendor, coaSecret!);
      outcome.adapter = "RADIUS_COA";

      const username = opts.radiusUserName;
      const sessionId = opts.acctSessionId ?? opts.sessionKey;
      if (!username || !sessionId) {
        throw new Error("RADIUS enforcement requires both User-Name and Acct-Session-Id");
      }

      const attrs = [attrStr(1, username), attrStr(44, sessionId)];
      const disconnect = opts.operation === "DISCONNECT";

      if (opts.operation === "COA_SPEED_CHANGE" || opts.operation === "QUOTA_APPLY") {
        const dl = opts.downloadKbps ?? 0;
        const ul = opts.uploadKbps ?? 0;
        if (dl <= 0 || ul <= 0) throw new Error("RADIUS speed enforcement requires positive download/upload kbps");
        attrs.push(vsaMikrotikRateLimit(dl, ul));
      } else if (!disconnect) {
        throw new Error(`Unsupported RADIUS enforcement operation: ${opts.operation}`);
      }

      const packet = buildCoaPacket(disconnect ? 40 : 43, coaSecret!, attrs);
      const coaHost = coaHostFromNasAddress(device.ipAddress);
      if (!Number.isInteger(device.coaPort) || device.coaPort < 1 || device.coaPort > 65535) {
        throw new Error("NAS CoA port must be an integer between 1 and 65535");
      }

      await sendCoa(
        coaHost,
        device.coaPort,
        coaSecret!,
        packet,
        disconnect ? DISCONNECT_ACK : COA_ACK,
        disconnect ? DISCONNECT_NAK : COA_NAK,
        5000,
        { correlationId, operation: opts.operation, nasFingerprint: fingerprintLogValue(device.ipAddress) },
      );

      outcome.status = "SUCCESS";
      outcome.detail = `${opts.detail ?? opts.operation} — ${disconnect ? "Disconnect" : "CoA"}-ACK from ${device.ipAddress}:${device.coaPort}`;

    } else {
      throw new Error(
        "No supported enforcement adapter is configured for this NAS and operation; no simulated success was recorded",
      );
    }
  } catch (err) {
    outcome.status = "FAILED";
    const errorClass = safeEnforcementErrorClass(err);
    outcome.detail = `${opts.operation} enforcement failed (${errorClass}); inspect NAS diagnostics`;
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  if (outcome.status === "SUCCESS" && opts.nasDeviceId) {
    // A verified control-plane exchange is also evidence that the NAS is
    // reachable; do not make a liveness-write failure mask the enforcement result.
    await db.nASDevice.updateMany({
      where: { id: opts.nasDeviceId },
      data: { lastSeenAt: new Date() },
    }).catch((error) => console.warn(JSON.stringify({
      event: "NAS_LAST_SEEN_UPDATE_FAILED",
      source: "ENFORCEMENT",
      nasDeviceId: opts.nasDeviceId,
      correlationId,
      errorName: error instanceof Error ? error.name : "unknown",
    })));
  }

  // A log-write failure must not turn a successful NAS action into a retryable
  // network failure. Return the real enforcement outcome and expose the missing
  // durable log explicitly; the structured server event carries the same ID.
  let logPersisted = true;
  try {
    await db.enforcementLog.create({
      data: {
        subscriptionId: opts.subscriptionId ?? null,
        nasDeviceId: opts.nasDeviceId ?? null,
        operation: opts.operation,
        adapter: outcome.adapter,
        detail: outcome.detail.slice(0, 2000),
        status: outcome.status,
        attempts: outcome.attempts,
        correlationId,
        durationMs,
      },
    });
  } catch (error) {
    logPersisted = false;
    console.error(JSON.stringify({
      event: "ENFORCEMENT_LOG_PERSISTENCE_FAILED",
      correlationId,
      operation: opts.operation,
      adapter: outcome.adapter,
      enforcementStatus: outcome.status,
      errorName: error instanceof Error ? error.name : "unknown",
    }));
  }

  return { ...outcome, correlationId, durationMs, logPersisted };
}
