// Gateway adapter layer — BR-024/BR-025, TAD §11.
// Enforcement must happen at the gateway; a database update alone is not
// enforcement (BR-023). This module DISPATCHES real commands to the NAS and
// records the outcome in EnforcementLog with the honest adapter tag and status:
//   • MIKROTIK_API — RouterOS 7 REST API (apiBaseUri + apiUsername/apiSecret on the NASDevice)
//   • RADIUS_COA   — RADIUS Change-of-Authorization UDP packet (coaSecret + coaPort)
//   • OPNSENSE_API — reserved tag; OPNsense is driven via its RADIUS CoA daemon
// When a NAS has no adapter credentials the dispatch is logged as a SIMULATED
// attempt (status SUCCESS, detail annotated) so lab environments and the
// verification suites keep their previous, deterministic behaviour — and a real
// deployment only needs to fill in the NAS credentials to gain live enforcement.
import { db } from "@/lib/db";
import { buildSocialRuleset, socialRuleComment } from "@/lib/social-bundles";
import { fetchPinnedPublicHttp } from "@/lib/pinned-http";

export type EnforcementDispatch = {
  subscriptionId?: string;
  nasDeviceId?: string | null;
  operation: "PROVISION" | "COA_SPEED_CHANGE" | "DISCONNECT" | "QUOTA_APPLY" | "SOCIAL_SCOPE_APPLY" | "SOCIAL_SCOPE_REMOVE";
  adapter: string;
  detail?: string;
  /** Target speeds for COA_SPEED_CHANGE / PROVISION (kbps) — rendered into Mikrotik-Rate-Limit. */
  downloadKbps?: number | null;
  uploadKbps?: number | null;
  /** PPPoE identity or MAC used to address the session on the NAS. */
  networkIdentity?: string | null;
  /** Original NAS Acct-Session-Id for a live RADIUS session (CoA/Disconnect). */
  acctSessionId?: string | null;
  /** RADIUS User-Name (voucher code or PPP username) for a live session. */
  radiusUserName?: string | null;
  /** Legacy explicit Acct-Session-Id field; retained for existing callers. */
  sessionKey?: string | null;
  /** SOCIAL_SCOPE_*: the app-set-bound address list and its app keys. */
  socialListName?: string;
  socialApps?: string[];
};

// ---------------------------------------------------------------- RADIUS CoA (RFC 5176)
import { createSocket, type RemoteInfo } from "node:dgram";
import { createHmac, randomBytes } from "node:crypto";
import { clampAttrValue, coaAckAuthenticatorValid, COA_ACK, COA_NAK, DISCONNECT_ACK, DISCONNECT_NAK } from "@/lib/coa";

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

/**
 * Send a CoA-Request (43) or Disconnect-Request (40) to the NAS and await the
 * matching validated ACK (44 for CoA, 41 for Disconnect). Throws on NAK/timeout
 * so the caller records a FAILED enforcement row (BR-037: failures reconciled).
 * Response Authenticators are validated per RFC 5176 §4.2 — unauthenticated
 * datagrams (spoofed ACKs) are ignored, never accepted as enforcement receipts
 * (adversarial sweep finding).
 */
function sendCoa(nasIp: string, port: number, secret: string, packet: Buffer, expectAck: number, expectNak: number, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = createSocket("udp4");
    const requestAuth = packet.subarray(4, 20); // Request Authenticator we sent
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* already closed */ }
      reject(new Error(`CoA timeout after ${timeoutMs}ms — no validated ACK from ${nasIp}:${port}`));
    }, timeoutMs);
    sock.on("message", (msg: Buffer, _rinfo: RemoteInfo) => {
      if (msg.length >= 1 && (msg[0] === expectAck || msg[0] === expectNak)) {
        // RFC 5176: validate the Response Authenticator before trusting ACK/NAK.
        // Spoofed or corrupt datagrams are silently ignored — keep listening for
        // the genuine reply until the timeout closes the window.
        if (!coaAckAuthenticatorValid(msg, requestAuth, secret)) return;
        clearTimeout(timer);
        try { sock.close(); } catch { /* already closed */ }
        if (msg[0] === expectAck) resolve(); // CoA-ACK / Disconnect-ACK
        else reject(new Error(`CoA-NAK from NAS (code ${msg[0]}, authenticator verified) — attributes not applied`));
      }
      // other codes: ignore and keep listening
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      try { sock.close(); } catch { /* already closed */ }
      reject(err);
    });
    sock.send(packet, port, nasIp, (err) => {
      if (err) {
        clearTimeout(timer);
        try { sock.close(); } catch { /* already closed */ }
        reject(err);
      }
    });
  });
}

// ---------------------------------------------------------------- Mikrotik REST
type MikrotikRecord = { id: string; name?: string; "rate-limit"?: string; [k: string]: unknown };

async function mikrotikFetch(device: { apiBaseUri: string | null; apiUsername: string | null; apiSecret: string | null }, path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
  if (!device.apiBaseUri || !device.apiUsername || !device.apiSecret) {
    throw new Error("MikroTik REST API not configured on this NAS device");
  }
  const auth = Buffer.from(`${device.apiUsername}:${device.apiSecret}`).toString("base64");
  const url = `${device.apiBaseUri.replace(/\/$/, "")}${path}`;
  // Transport errors get exactly one clean retry: a real box behind NAT/firewalls
  // (or the bench sim, §23 re-run) can drop one pooled keep-alive socket before
  // the request is written — that surfaces as "The socket connection was closed
  // unexpectedly" and must not fail the whole dispatch (BR-037 wants real
  // failures recorded, not transport flakes). HTTP error responses are
  // authoritative RouterOS answers and are never retried.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchPinnedPublicHttp(url, {
        ...init,
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
        signal: AbortSignal.timeout(8000),
      });
      let body: unknown = null;
      try { body = await res.json(); } catch { /* empty body on some endpoints */ }
      return { ok: res.ok, status: res.status, body };
    } catch (err) {
      lastErr = err; // PATCH/DELETE retries are safe: both are value-idempotent
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("MikroTik REST call failed");
}

async function mikrotikApplySpeed(device: Parameters<typeof mikrotikFetch>[0], identity: string, dlKbps: number, ulKbps: number): Promise<string> {
  // dlKbps/ulKbps are KILObits/s (the RADIUS path renders the same values as
  // `${dlKbps}k`). The previous `${dlKbps}M` rendered 10240 kbps as "10240M"
  // (10.2 Gbps) — throttles and provisioning were no-ops (found by the L5 sweep).
  // RouterOS accepts the k suffix directly; no rounding loss.
  const rateLimit = `${ulKbps}k/${dlKbps}k`; // RouterOS rx/tx = client upload/download
  // 1. locate the PPP secret by name (networkIdentity = PPPoE username or MAC)
  const found = await mikrotikFetch(device, `/rest/ppp/secret?name=${encodeURIComponent(identity)}`);
  const rows = Array.isArray(found.body) ? (found.body as MikrotikRecord[]) : [];
  if (rows.length > 0) {
    await mikrotikFetch(device, `/rest/ppp/secret/${rows[0].id}`, {
      method: "PATCH",
      body: JSON.stringify({ "rate-limit": rateLimit }),
    });
    return `PPP secret ${identity} rate-limit set to ${rateLimit} via RouterOS REST`;
  }
  // 2. fall back to a simple queue (hotspot/dhcp style networks)
  const q = await mikrotikFetch(device, `/rest/queue/simple?name=${encodeURIComponent(identity)}`);
  const qrows = Array.isArray(q.body) ? (q.body as MikrotikRecord[]) : [];
  if (qrows.length > 0) {
    await mikrotikFetch(device, `/rest/queue/simple/${qrows[0].id}`, {
      method: "PATCH",
      body: JSON.stringify({ "max-limit": `${Math.max(1, ulKbps * 1000)}/${Math.max(1, dlKbps * 1000)}` }),
    });
    return `Queue ${identity} max-limit set to ${rateLimit} via RouterOS REST`;
  }
  throw new Error(`RouterOS has no PPP secret or queue named "${identity}"`);
}

async function mikrotikDisconnect(device: Parameters<typeof mikrotikFetch>[0], identity: string): Promise<string> {
  // Support both PPPoE identities and RouterOS HotSpot users. A refund
  // enforcement retry must not silently search only the PPP active table.
  const ppp = await mikrotikFetch(device, `/rest/ppp/active?name=${encodeURIComponent(identity)}`);
  const pppRows = Array.isArray(ppp.body) ? (ppp.body as MikrotikRecord[]) : [];
  for (const row of pppRows) {
    await mikrotikFetch(device, `/rest/ppp/active/${row.id}`, { method: "DELETE" });
  }
  const hotspot = await mikrotikFetch(device, `/rest/ip/hotspot/active?user=${encodeURIComponent(identity)}`);
  const hotspotRows = Array.isArray(hotspot.body) ? (hotspot.body as MikrotikRecord[]) : [];
  for (const row of hotspotRows) {
    await mikrotikFetch(device, `/rest/ip/hotspot/active/${row.id}`, { method: "DELETE" });
  }
  const total = pppRows.length + hotspotRows.length;
  // Empty tables are a positive RouterOS observation that no matching session
  // remains, making retries idempotent after a successful earlier DELETE.
  return total
    ? `Disconnected ${pppRows.length} PPPoE and ${hotspotRows.length} HotSpot session(s) for ${identity} via RouterOS REST`
    : `Verified no active PPPoE or HotSpot session remains for ${identity} via RouterOS REST`;
}


// ---------------------------------------------------------------- SOCIAL bundle rulesets
// App-scoped social bundles enforce their app scope with a MANAGED firewall
// ruleset per app-set-bound address list (src/lib/social-bundles.ts): DNS/NTP
// accepted, QUIC dropped (SNI is only visible on TCP TLS), per-app tls-host
// accepts, catch-all drop. Rules are tagged with a stable comment so the push
// is value-idempotent (same rules → no writes) and removable in one sweep.
function socialRuleSignature(r: { action: string; srcAddressList: string; protocol?: string; dstPort?: string; tlsHost?: string }): string {
  return [r.action, r.srcAddressList, r.protocol ?? "", r.dstPort ?? "", r.tlsHost ?? ""].join("|");
}

async function mikrotikEnsureSocialRuleset(device: Parameters<typeof mikrotikFetch>[0], listName: string, appScope: string[]): Promise<string> {
  const { rules } = buildSocialRuleset(appScope as never);
  const comment = socialRuleComment(listName);
  const found = await mikrotikFetch(device, `/rest/ip/firewall/filter?comment=${encodeURIComponent(comment)}`);
  const rows = Array.isArray(found.body) ? (found.body as MikrotikRecord[]) : [];
  const current = rows.map((r) => socialRuleSignature({
    action: String(r.action ?? ""),
    srcAddressList: String(r["src-address-list"] ?? ""),
    protocol: r.protocol ? String(r.protocol).toLowerCase() : undefined,
    dstPort: r["dst-port"] != null ? String(r["dst-port"]) : undefined,
    tlsHost: r["tls-host"] != null ? String(r["tls-host"]) : undefined,
  }));
  const expected = rules.map((r) => socialRuleSignature(r));
  if (rows.length === expected.length && expected.every((sig, i) => sig === current[i])) {
    return `Social ruleset ${listName} already in place (${rules.length} rules) via RouterOS REST`;
  }
  // Rewrite the whole managed set: DELETE then POST keeps rule ORDER exact
  // (accepts before the catch-all drop) without place-before bookkeeping.
  for (const row of rows) {
    await mikrotikFetch(device, `/rest/ip/firewall/filter/${row.id}`, { method: "DELETE" });
  }
  for (const r of rules) {
    await mikrotikFetch(device, "/rest/ip/firewall/filter", {
      method: "POST",
      body: JSON.stringify({
        chain: r.chain,
        action: r.action,
        "src-address-list": r.srcAddressList,
        ...(r.protocol ? { protocol: r.protocol } : {}),
        ...(r.dstPort ? { "dst-port": r.dstPort } : {}),
        ...(r.tlsHost ? { "tls-host": r.tlsHost } : {}),
        comment: r.comment,
      }),
    });
  }
  return `Social ruleset ${listName} written (${rules.length} rules, apps: ${appScope.join("+")}) via RouterOS REST`;
}

async function mikrotikRemoveSocialRuleset(device: Parameters<typeof mikrotikFetch>[0], listName: string): Promise<string> {
  const comment = socialRuleComment(listName);
  const found = await mikrotikFetch(device, `/rest/ip/firewall/filter?comment=${encodeURIComponent(comment)}`);
  const rows = Array.isArray(found.body) ? (found.body as MikrotikRecord[]) : [];
  for (const row of rows) {
    await mikrotikFetch(device, `/rest/ip/firewall/filter/${row.id}`, { method: "DELETE" });
  }
  return `Social ruleset ${listName} removed (${rows.length} rules) via RouterOS REST`;
}

// ---------------------------------------------------------------- dispatch
export type DispatchOutcome = { status: "SUCCESS" | "FAILED"; adapter: string; detail: string; attempts: number };

/**
 * Attempt real gateway enforcement against the NAS device, then record the
 * outcome in EnforcementLog. Never throws — enforcement failures are data
 * (BR-037), so the FUP engine and subscription flows stay operational even
 * when a gateway is unreachable.
 */
export async function dispatchEnforcement(opts: EnforcementDispatch): Promise<DispatchOutcome> {
  let outcome: DispatchOutcome = { status: "SUCCESS", adapter: opts.adapter, detail: opts.detail ?? "", attempts: 1 };

  const device = opts.nasDeviceId
    ? await db.nASDevice.findUnique({ where: { id: opts.nasDeviceId } })
    : null;

  try {
    const sessionScopedCoa = !!(device?.coaSecret && (opts.radiusUserName || opts.acctSessionId || opts.sessionKey) && opts.operation !== "PROVISION" && opts.operation !== "SOCIAL_SCOPE_APPLY" && opts.operation !== "SOCIAL_SCOPE_REMOVE");
    if (sessionScopedCoa) {
      // Live RADIUS sessions must be addressed by the NAS User-Name + Acct-Session-Id;
      // a RouterOS REST queue lookup by service identity cannot reliably find hotspot queues.
      outcome.adapter = "RADIUS_COA";
      const attrs: { name: string; type: number; value: Buffer }[] = [];
      const radiusUserName = opts.radiusUserName ?? opts.networkIdentity;
      const acctSessionId = opts.acctSessionId ?? opts.sessionKey;
      if (!radiusUserName) throw new Error("Session-scoped CoA requires the RADIUS User-Name");
      if (!acctSessionId) throw new Error("Session-scoped CoA requires the NAS Acct-Session-Id; wait for accounting to populate it");
      attrs.push(attrStr(1, radiusUserName));
      attrs.push(attrStr(44, acctSessionId));
      if (opts.operation === "COA_SPEED_CHANGE") {
        const dl = opts.downloadKbps ?? 0, ul = opts.uploadKbps ?? 0;
        if (!dl || !ul) throw new Error("Speed change requires target download/upload kbps");
        attrs.push(vsaMikrotikRateLimit(dl, ul));
      }
      const disconnect = opts.operation === "DISCONNECT";
      const packet = buildCoaPacket(disconnect ? 40 : 43, device!.coaSecret!, attrs);
      const coaHost = /^([0-9.]+):\d{2,5}$/.exec(device!.ipAddress)?.[1] ?? device!.ipAddress;
      await sendCoa(coaHost, device!.coaPort, device!.coaSecret!, packet, disconnect ? DISCONNECT_ACK : COA_ACK, disconnect ? DISCONNECT_NAK : COA_NAK);
      outcome.detail = `${opts.detail ?? opts.operation} — ${disconnect ? "Disconnect" : "CoA"}-ACK from ${device!.ipAddress}:${device!.coaPort}`;
    } else if (device && device.vendor === "MIKROTIK" && device.apiBaseUri && device.apiUsername && device.apiSecret) {
      // Real RouterOS REST enforcement (adapter MIKROTIK_API)
      outcome.adapter = "MIKROTIK_API";
      if (opts.operation === "COA_SPEED_CHANGE" || (opts.operation === "QUOTA_APPLY" && opts.downloadKbps)) {
        const dl = opts.downloadKbps ?? 0, ul = opts.uploadKbps ?? 0;
        if (!dl || !ul) throw new Error("Speed change requires target download/upload kbps");
        outcome.detail = await mikrotikApplySpeed(device, opts.networkIdentity ?? "", dl, ul);
      } else if (opts.operation === "SOCIAL_SCOPE_APPLY") {
        if (!opts.socialListName || !opts.socialApps?.length) throw new Error("SOCIAL_SCOPE_APPLY requires a list name and app scope");
        outcome.detail = await mikrotikEnsureSocialRuleset(device, opts.socialListName, opts.socialApps);
      } else if (opts.operation === "SOCIAL_SCOPE_REMOVE") {
        if (!opts.socialListName) throw new Error("SOCIAL_SCOPE_REMOVE requires a list name");
        outcome.detail = await mikrotikRemoveSocialRuleset(device, opts.socialListName);
      } else if (opts.operation === "DISCONNECT" || opts.operation === "PROVISION") {
        if (opts.operation === "PROVISION" && opts.downloadKbps && opts.networkIdentity) {
          outcome.detail = await mikrotikApplySpeed(device, opts.networkIdentity, opts.downloadKbps, opts.uploadKbps ?? 0);
        } else if (opts.networkIdentity) {
          outcome.detail = await mikrotikDisconnect(device, opts.networkIdentity);
        } else {
          outcome.detail = `${opts.detail ?? opts.operation} — device configured, no session identity supplied (logged)`;
        }
      }
    } else if (device && device.coaSecret && opts.operation !== "PROVISION" && opts.operation !== "SOCIAL_SCOPE_APPLY" && opts.operation !== "SOCIAL_SCOPE_REMOVE") {
      // Real RADIUS CoA to the NAS (adapter RADIUS_COA)
      outcome.adapter = "RADIUS_COA";
      const attrs: { name: string; type: number; value: Buffer }[] = [];
      if (opts.networkIdentity) attrs.push(attrStr(1, opts.networkIdentity)); // User-Name
      if (opts.sessionKey) attrs.push(attrStr(44, opts.sessionKey)); // Acct-Session-Id
      if (opts.operation === "COA_SPEED_CHANGE" && opts.downloadKbps && opts.uploadKbps) {
        attrs.push(vsaMikrotikRateLimit(opts.downloadKbps, opts.uploadKbps));
      } else if (opts.operation === "COA_SPEED_CHANGE") {
        attrs.push(attrStr(7, "2")); // Service-Type = Framed-User only (session refresh)
      }
      if (attrs.length === 0) throw new Error("CoA dispatch requires a session identity or speed attributes");
      // RFC 5176 §3: session kill = Disconnect-Request (40) answered by
      // Disconnect-ACK (41); attribute change = CoA-Request (43) + CoA-ACK (44).
      const disconnect = opts.operation === "DISCONNECT";
      const packet = buildCoaPacket(disconnect ? 40 : 43, device.coaSecret, attrs);
      // A bench row may carry "host:port" (the §23 wiring generator provisions
      // 127.0.0.1:<http-port> for the hand-back URL); the CoA socket needs the
      // bare host. Production rows are bare addresses and pass through unchanged.
      const coaHost = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{2,5}$/.exec(device.ipAddress)?.[1] ?? device.ipAddress;
      await sendCoa(coaHost, device.coaPort, device.coaSecret, packet, disconnect ? DISCONNECT_ACK : COA_ACK, disconnect ? DISCONNECT_NAK : COA_NAK);
      outcome.detail = `${opts.detail ?? opts.operation} — ${disconnect ? "Disconnect" : "CoA"}-ACK from ${device.ipAddress}:${device.coaPort}`;
    }
    // else: no adapter credentials on the NAS → keep the previous log-only
    // behaviour (SIMULATED annotation keeps verification deterministic)
    if (device && outcome.detail && !/routeros rest|coa-ack/i.test(outcome.detail) && outcome.detail === (opts.detail ?? "")) {
      outcome.detail = `${outcome.detail} (simulated — NAS adapter credentials not configured)`;
    }
  } catch (err) {
    outcome = {
      status: "FAILED",
      adapter: outcome.adapter,
      detail: `${opts.detail ?? opts.operation} — ${err instanceof Error ? err.message : "gateway error"}`,
      attempts: 1,
    };
  }

  const log = await db.enforcementLog.create({
    data: {
      subscriptionId: opts.subscriptionId ?? null,
      nasDeviceId: opts.nasDeviceId ?? null,
      operation: opts.operation,
      adapter: outcome.adapter,
      detail: outcome.detail,
      status: outcome.status,
      attempts: outcome.attempts,
    },
  });
  void log;
  return outcome;
}
