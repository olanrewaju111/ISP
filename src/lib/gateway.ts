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


async function mikrotikFetch(
  device: { apiBaseUri: string | null; apiUsername: string | null; apiSecret: string | null },
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  if (!device.apiBaseUri || !device.apiUsername || !device.apiSecret) {
    throw new Error("MikroTik REST API not configured on this NAS device");
  }

  const method = (init?.method ?? "GET").toUpperCase();
  const auth = Buffer.from(`${device.apiUsername}:${device.apiSecret}`).toString("base64");
  const url = `${device.apiBaseUri.replace(/\/$/, "")}${path}`;

  // Only GET is retried. Never replay POST/PATCH/DELETE after an ambiguous
  // transport failure: the NAS may already have applied the mutation.
  const maxAttempts = method === "GET" ? 2 : 1;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchPinnedPublicHttp(url, {
        ...init,
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/json",
          ...(init?.headers ?? {}),
        },
        signal: AbortSignal.timeout(8000),
      });

      let body: unknown = null;
      const raw = await res.text().catch(() => "");
      if (raw) {
        try { body = JSON.parse(raw); }
        catch { body = raw.slice(0, 500); }
      }

      if (!res.ok) {
        const detail = typeof body === "string" ? body : JSON.stringify(body);
        throw new Error(`RouterOS REST ${method} ${path} failed HTTP ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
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
  if (!Number.isSafeInteger(dlKbps) || !Number.isSafeInteger(ulKbps) || dlKbps <= 0 || ulKbps <= 0) {
    throw new Error("Speed enforcement requires positive integer download/upload kbps");
  }

  const rateLimit = `${ulKbps}k/${dlKbps}k`;

  const found = await mikrotikFetch(
    device,
    `/rest/ppp/secret?name=${encodeURIComponent(identity)}`,
  );
  const rows = Array.isArray(found.body) ? found.body as MikrotikRecord[] : [];

  if (rows.length > 0) {
    const target = rows[0];
    if (!target.id) throw new Error("RouterOS PPP secret response has no row ID");

    await mikrotikFetch(device, `/rest/ppp/secret/${encodeURIComponent(target.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ "rate-limit": rateLimit }),
    });

    const verify = await mikrotikFetch(
      device,
      `/rest/ppp/secret?name=${encodeURIComponent(identity)}`,
    );
    const verified = Array.isArray(verify.body) ? verify.body as MikrotikRecord[] : [];
    if (!verified.some(row => row["rate-limit"] === rateLimit)) {
      throw new Error(`RouterOS did not confirm PPP rate-limit ${rateLimit} for ${identity}`);
    }
    return `PPP secret ${identity} rate-limit verified as ${rateLimit} via RouterOS REST`;
  }

  const q = await mikrotikFetch(
    device,
    `/rest/queue/simple?name=${encodeURIComponent(identity)}`,
  );
  const qrows = Array.isArray(q.body) ? q.body as MikrotikRecord[] : [];

  if (qrows.length > 0) {
    const target = qrows[0];
    if (!target.id) throw new Error("RouterOS queue response has no row ID");

    const maxLimit = `${ulKbps * 1000}/${dlKbps * 1000}`;
    await mikrotikFetch(device, `/rest/queue/simple/${encodeURIComponent(target.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ "max-limit": maxLimit }),
    });

    const verify = await mikrotikFetch(
      device,
      `/rest/queue/simple?name=${encodeURIComponent(identity)}`,
    );
    const verified = Array.isArray(verify.body) ? verify.body as MikrotikRecord[] : [];
    if (!verified.some(row => row["max-limit"] === maxLimit)) {
      throw new Error(`RouterOS did not confirm queue max-limit ${maxLimit} for ${identity}`);
    }
    return `Queue ${identity} max-limit verified as ${maxLimit} via RouterOS REST`;
  }

  throw new Error(`RouterOS has no PPP secret or queue named "${identity}"`);
}

async function mikrotikDisconnect(
  device: Parameters<typeof mikrotikFetch>[0],
  identity: string,
): Promise<string> {
  if (!identity.trim()) throw new Error("Disconnect requires a network identity");

  const pppPath = `/rest/ppp/active?name=${encodeURIComponent(identity)}`;
  const hotspotPath = `/rest/ip/hotspot/active?user=${encodeURIComponent(identity)}`;

  const ppp = await mikrotikFetch(device, pppPath);
  const pppRows = Array.isArray(ppp.body) ? ppp.body as MikrotikRecord[] : [];

  const hotspot = await mikrotikFetch(device, hotspotPath);
  const hotspotRows = Array.isArray(hotspot.body) ? hotspot.body as MikrotikRecord[] : [];

  for (const row of pppRows) {
    if (!row.id) throw new Error("RouterOS PPP active row has no ID; refusing unverified deletion");
    await mikrotikFetch(device, `/rest/ppp/active/${encodeURIComponent(row.id)}`, { method: "DELETE" });
  }

  for (const row of hotspotRows) {
    if (!row.id) throw new Error("RouterOS HotSpot active row has no ID; refusing unverified deletion");
    await mikrotikFetch(device, `/rest/ip/hotspot/active/${encodeURIComponent(row.id)}`, { method: "DELETE" });
  }

  // Re-read both tables. A successful DELETE response alone is not proof
  // that the subscriber's session is gone.
  const [pppAfter, hotspotAfter] = await Promise.all([
    mikrotikFetch(device, pppPath),
    mikrotikFetch(device, hotspotPath),
  ]);

  const remainingPpp = Array.isArray(pppAfter.body) ? pppAfter.body as MikrotikRecord[] : [];
  const remainingHotspot = Array.isArray(hotspotAfter.body) ? hotspotAfter.body as MikrotikRecord[] : [];

  if (remainingPpp.length || remainingHotspot.length) {
    throw new Error(
      `RouterOS disconnect not confirmed for ${identity}: ${remainingPpp.length} PPP and ${remainingHotspot.length} HotSpot session(s) remain`,
    );
  }

  return `Verified no active PPPoE or HotSpot session remains for ${identity} via RouterOS REST (removed ${pppRows.length + hotspotRows.length})`;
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
  let outcome: DispatchOutcome = {
    status: "FAILED",
    adapter: "UNCONFIGURED",
    detail: opts.detail ?? opts.operation,
    attempts: 1,
  };

  try {
    if (!opts.nasDeviceId) {
      throw new Error("No NAS device ID supplied; enforcement was not attempted");
    }

    const device = await db.nASDevice.findUnique({ where: { id: opts.nasDeviceId } });
    if (!device) throw new Error(`NAS device ${opts.nasDeviceId} was not found`);

    const sessionScoped =
      Boolean(device.coaSecret) &&
      Boolean(opts.radiusUserName || opts.acctSessionId || opts.sessionKey) &&
      !["PROVISION", "SOCIAL_SCOPE_APPLY", "SOCIAL_SCOPE_REMOVE"].includes(opts.operation);

    if (sessionScoped) {
      outcome.adapter = "RADIUS_COA";

      const username = opts.radiusUserName ?? opts.networkIdentity;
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

      const packet = buildCoaPacket(disconnect ? 40 : 43, device.coaSecret!, attrs);
      const coaHost = /^([0-9.]+):\d{2,5}$/.exec(device.ipAddress)?.[1] ?? device.ipAddress;

      await sendCoa(
        coaHost,
        device.coaPort,
        device.coaSecret!,
        packet,
        disconnect ? DISCONNECT_ACK : COA_ACK,
        disconnect ? DISCONNECT_NAK : COA_NAK,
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
          // Provisioning is a speed/profile operation. It must never fall
          // through to DISCONNECT when its inputs are incomplete.
          outcome.detail = await mikrotikApplySpeed(
            device,
            opts.networkIdentity ?? "",
            opts.downloadKbps ?? 0,
            opts.uploadKbps ?? 0,
          );
          break;
        }
        case "DISCONNECT": {
          outcome.detail = await mikrotikDisconnect(device, opts.networkIdentity ?? "");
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
      outcome.adapter = "RADIUS_COA";

      const username = opts.radiusUserName ?? opts.networkIdentity;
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

      const packet = buildCoaPacket(disconnect ? 40 : 43, device.coaSecret, attrs);
      const coaHost = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{2,5}$/.exec(device.ipAddress)?.[1] ?? device.ipAddress;

      await sendCoa(
        coaHost,
        device.coaPort,
        device.coaSecret,
        packet,
        disconnect ? DISCONNECT_ACK : COA_ACK,
        disconnect ? DISCONNECT_NAK : COA_NAK,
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
    outcome.detail = `${opts.detail ?? opts.operation} — ${err instanceof Error ? err.message : "gateway error"}`;
  }

  // Deliberately outside the enforcement try/catch. If audit persistence fails
  // after a NAS action, surface that separately; callers must not blindly retry
  // an operation whose network outcome may already have succeeded.
  await db.enforcementLog.create({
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

  return outcome;
}
