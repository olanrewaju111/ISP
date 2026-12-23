// Real captive portal core — hotspot voucher connect (FR-RAD-002 voucher path,
// FR-VCH-009/010, BR-012/BR-015, BRD "public hotspot access").
//
// How a real captive portal plugs into this stack:
//   1. The NAS (MikroTik hotspot / CoovaChilli) intercepts an unauthenticated
//      client and redirects its browser to /hotspot with query params
//      (nas=, mac=, ip=, dst= — chilli additionally uamip/uamport).
//   2. The visitor enters a voucher code bought from an agent (BR-012: codes
//      move wholesale → sold → redeemed; central stock cannot be redeemed).
//   3. connectVoucher() classifies the code, auto-provisions the walk-in
//      customer/account/HOTSPOT service for the device MAC (first visit only),
//      and redeems the code against that service via redeemVoucher() — the
//      same single-redemption path as staff redemption (BR-015).
//   4. RouterOS HTTP-CHAP: the portal computes a challenge-bound response
//      and POSTs it to the registered NAS /login endpoint. CoovaChilli retains
//      its separate legacy /logon adapter. The NAS then does a
//      REAL RADIUS Access-Request → FreeRADIUS → /api/aaa/radius/authorize →
//      voucher accept with Session-Timeout / bandwidth VSAs (TAD §10.3).
//   5. Accounting flows through the existing RADIUS path (FR-RAD-004..012).
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { redeemVoucher } from "@/lib/voucher";
import { isPrivateIpv4 } from "@/lib/url-guard";
import { maxNumericSuffix } from "@/lib/sequence";
import { SOCIAL_APPS, parseAppScope } from "@/lib/social-bundles";
import { remainingMb } from "@/lib/rollover";

// --------------------------------------------------------------- pure helpers

/** Canonicalise a MAC from any NAS dialect (`aa-bb-cc…`, `aabbcc…`, dotted) → `AA:BB:CC:DD:EE:FF`, or null. */
export function normalizeMac(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const hex = raw.trim().replace(/[:.\-\s]/g, "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) return null;
  return hex.toUpperCase().match(/.{2}/g)!.join(":");
}

/**
 * Device identity for the walk-in HOTSPOT service (Service.networkIdentity,
 * unique). MAC when the NAS provided one, else the client IP, else a random
 * portal id — direct portal visits without NAS params still work in the lab.
 */
export function deviceIdentity(mac: string | null | undefined, ip?: string | null): string {
  const m = normalizeMac(mac);
  if (m) return m;
  const cleanIp = (ip ?? "").trim().slice(0, 45);
  if (/^[0-9a-fA-F.:]{3,45}$/.test(cleanIp)) return `IP-${cleanIp}`;
  return `PORTAL-${randomBytes(4).toString("hex").toUpperCase()}`;
}

/** Where the client originally wanted to go — echoed back through the NAS login, never trusted as a portal link. */
export function safeDst(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().slice(0, 512);
  if (!/^https?:\/\//i.test(v)) return null; // no javascript:/data: injections into the NAS redirect
  return v;
}

export type NasRedirect =
  | { adapter: "MIKROTIK"; url: string }
  | { adapter: "CHILLI"; url: string }
  | { adapter: "NONE"; url: null };

/**
 * Trust gate for CoovaChilli hand-back params. Both uamip and uamport are
 * browser-supplied and therefore untrusted. The only accepted destination is
 * the exact registered private IPv4 hotspot endpoint on the selected NAS
 * record. A registered address without a port defaults to CoovaChilli's 3990
 * listener; an explicit registered port must match exactly. This prevents
 * voucher credentials in the required /logon query from reaching arbitrary
 * LAN hosts or other services on the NAS itself.
 */
export function chilliHandbackTrusted(uamip: string | null | undefined, knownNasIps: string[] = [], uamport?: string | null): boolean {
  // uamip/uamport arrive from the visitor's browser and are not proof that the
  // request traversed a particular controller. RFC1918 membership alone is
  // insufficient: an attacker on the LAN could nominate another internal host
  // and cause the voucher username/password to be sent to it in the /logon URL.
  // Trust only an exact IPv4 literal already registered as a NAS hotspot
  // address (or its explicitly registered RADIUS address for legacy deployments).
  const ip = (uamip ?? "").trim();
  const requestedPort = Number(uamport);
  if (isIP(ip) !== 4 || !/^\d{1,5}$/.test(String(uamport ?? "")) ||
      !Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) return false;
  const [first, second] = ip.split(".").map(Number);
  const rfc1918 = first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
  if (!rfc1918) return false;
  return knownNasIps.some((registered) => {
    const configured = registered.trim();
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(configured);
    if (!match) return false;
    const registeredIp = match[1];
    const registeredPort = Number(match[2] ?? "3990");
    return registeredIp === ip && registeredPort === requestedPort && isIP(registeredIp) === 4;
  });
}

/**
 * Build the trusted RouterOS login endpoint. Credentials are deliberately NOT
 * placed in the URL: the portal calculates a challenge-bound CHAP response and
 * submits it by POST. `hotspotAddress` is the client-facing login IP; `ipAddress`
 * remains the RADIUS source IP. The NAS performs the authoritative RADIUS request.
 */
export function buildNasRedirect(opts: {
  code: string;
  dst?: string | null;
  nasIpAddress?: string | null;
  uamip?: string | null;
  uamport?: string | null;
}): NasRedirect {
  const dst = safeDst(opts.dst);
  // Browser-supplied UAM values are accepted only when both IP and port
  // exactly match the selected NAS's registered hotspot endpoint.
  const uamip = (opts.uamip ?? "").trim();
  const uamport = (opts.uamport ?? "").trim();
  const registeredEndpoint = (opts.nasIpAddress ?? "").trim();
  const endpointMatch = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(registeredEndpoint);
  const registeredUamIp = endpointMatch?.[1] ?? "";
  const registeredUamPort = Number(endpointMatch?.[2] ?? "3990");
  const uamPortNumber = Number(uamport);
  if (endpointMatch && isIP(registeredUamIp) === 4 && isPrivateIpv4(registeredUamIp) &&
      uamip === registeredUamIp &&
      /^\d{1,5}$/.test(uamport) && Number.isInteger(uamPortNumber) &&
      uamPortNumber >= 1 && uamPortNumber <= 65535 && uamPortNumber === registeredUamPort) {
    const q = new URLSearchParams({ username: opts.code, password: opts.code });
    return { adapter: "CHILLI", url: `http://${uamip}:${uamPortNumber}/logon?${q.toString()}` };
  }
  const nasIp = (opts.nasIpAddress ?? "").trim();
  // An explicit host:port is a bench/lab NAS on a nonstandard HTTP port (the
  // §23 wiring generator provisions one on 127.0.0.1:<port>); a physical
  // RouterOS box serves hotspot login on :80 and stores a bare address, so the
  // URL stays identical to the §21 pattern there.
  const hostPort = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(nasIp);
  const loginHost = hostPort ? hostPort[1] : nasIp;
  const loginPort = hostPort ? Number(hostPort[2]) : 80;
  const octets = loginHost.split(".");
  const validIpv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(loginHost)
    && octets.length === 4
    && octets.every((part) => Number(part) >= 0 && Number(part) <= 255);
  const [a, b] = octets.map(Number);
  const rfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  // The URL guard also blocks documentation/reserved ranges; HotSpot login
  // endpoints must specifically be RFC1918 client-reachable addresses.
  const internalHostname = /^(?:gateway\.int\.myworldconnect\.com|(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.int\.myworldconnect\.com))$/i.test(loginHost);
  const privateLoginHost = (validIpv4 && rfc1918 && isPrivateIpv4(loginHost))
    || internalHostname
    || (Boolean(hostPort) && loginHost === "127.0.0.1"); // explicit loopback host:port is test-lab only
  if (nasIp && privateLoginHost && Number.isInteger(loginPort) && loginPort >= 1 && loginPort <= 65535) {
    const q = new URLSearchParams({ popup: "true" });
    if (dst) q.set("dst", dst);
    return { adapter: "MIKROTIK", url: `http://${loginHost}${hostPort ? ":" + loginPort : ""}/login?${q.toString()}` };
  }
  return { adapter: "NONE", url: null }; // lab / direct visit — the receipt stands alone
}

// ------------------------------------------------------- connect decision map

export type ConnectOutcome =
  | "REDEEM" // valid sold code — activate now
  | "RECONNECT" // already redeemed, subscription still live — same code logs back in
  | "ALREADY_USED"
  | "SUBSCRIPTION_ENDED"
  | "SUBSCRIPTION_EXHAUSTED"
  | "NOT_SOLD_YET"
  | "CODE_EXPIRED"
  | "CODE_REVOKED"
  | "DEVICE_MISMATCH"; // BR-016: live code presented from a DIFFERENT device than the one that redeemed it

export type VoucherShape = {
  status: string;
  expiresAt: Date | null;
  subscription: { status: string; expiryTime: Date | null; remainingMb?: number | null } | null;
};

/**
 * Pure lifecycle classification for the portal (mirrors redeemVoucher's
 * transactional gates — the engine remains the enforcement path, this only
 * picks the user-facing outcome and message).
 */
export function classifyVoucher(v: VoucherShape, now = new Date()): { outcome: ConnectOutcome } {
  const lifecycle = ["REDEEMED", "CANCELLED", "REVOKED", "EXPIRED"];
  if (lifecycle.includes(v.status)) {
    if (v.status === "CANCELLED" || v.status === "REVOKED") return { outcome: "CODE_REVOKED" };
    if (v.status === "EXPIRED" || (v.expiresAt && v.expiresAt < now)) return { outcome: "CODE_EXPIRED" };
    const sub = v.subscription;
    if (sub && sub.status === "ACTIVE" && (!sub.expiryTime || sub.expiryTime > now)) {
      if (sub.remainingMb !== undefined && sub.remainingMb !== null && sub.remainingMb <= 0) {
        return { outcome: "SUBSCRIPTION_EXHAUSTED" };
      }
      return { outcome: "RECONNECT" }; // same code re-authenticates while the plan runs and data remains
    }
    return { outcome: "SUBSCRIPTION_ENDED" };
  }
  if (v.expiresAt && v.expiresAt < now) return { outcome: "CODE_EXPIRED" };
  if (["AVAILABLE", "RESERVED", "GENERATED"].includes(v.status)) return { outcome: "NOT_SOLD_YET" };
  return { outcome: "REDEEM" }; // PURCHASED | SOLD | ASSIGNED
}

export function connectMessage(outcome: ConnectOutcome): string {
  switch (outcome) {
    case "REDEEM":
      return "Connecting you…";
    case "RECONNECT":
      return "Welcome back — this code is still active on this device.";
    case "ALREADY_USED":
      return "This code has already been used and cannot be redeemed again.";
    case "SUBSCRIPTION_ENDED":
      return "This code has already been used and its access plan has ended. Buy a new code from any Heedfx agent to get back online.";
    case "SUBSCRIPTION_EXHAUSTED":
      return "This bundle's data allowance has been used up. Buy a new bundle to continue browsing.";
    case "NOT_SOLD_YET":
      return "This code is still in stock and has not been sold yet — buy an activated code from a Heedfx agent.";
    case "CODE_EXPIRED":
      return "This code has expired and can no longer be used.";
    case "CODE_REVOKED":
      return "This code was revoked and cannot be used. Contact support if you paid for it.";
    case "DEVICE_MISMATCH":
      // BR-016: the code already lives on the device that first used it — the
      // paper ending up in someone else's hands must not grant them access.
      return "This code is already active on the device that first used it. One code works only on that device — if this is your device, connect from it; otherwise buy a new code from any Heedfx agent.";
  }
}

/**
 * BR-016 device binding — does the reconnecting device match the device that
 * redeemed the code? Identities are the canonical walk-in forms (normalizeMac
 * output, `IP-<addr>` fallback, `PORTAL-<random>` lab fallback):
 *   MAC vs MAC      → compare canonically (separator/case dialects collapse)
 *   IP- vs IP-      → compare verbatim (stable hotspot-subnet address)
 *   anything mixed  → NOT a match (an unverifiable device never gets in)
 *   bound PORTAL-…  → identity was never established by the NAS; fail closed.
 *                     A random portal identifier is not proof of possession.
 */
export function voucherDeviceMatches(incomingIdentity: string, boundIdentity: string): boolean {
  // Reconnect is only defensible when BOTH identities are real MAC addresses.
  // IP-… and PORTAL-… are caller-influenced fallbacks, not device credentials;
  // equality of two such strings must never authorise a redeemed voucher.
  const a = normalizeMac(incomingIdentity);
  const b = normalizeMac(boundIdentity);
  return Boolean(a && b && a === b);
}

// ------------------------------------------------------- walk-in provisioning

export const HOTSPOT_WALKIN_CUSTOMER_CODE = "HFX-C-HOTSPOT";
export const HOTSPOT_WALKIN_ACCOUNT_NUMBER = "HFX-A-HOTSPOT";

/** Real customer account a walk-in device can be linked to (portal self-registration). */
export type WalkinOwner = { accountId: string; accountNumber: string };

/**
 * One shared walk-in customer + account; one HOTSPOT service per device MAC
 * (Service.networkIdentity is unique). Keeps hotspot devices fully traceable
 * in customers/subscriptions/reports without spraying PII-less customer rows.
 *
 * `owner` — captive-portal self-registration (Runbook §25): when a walk-in
 * creates a real account from the portal, this function either provisions the
 * device's HOTSPOT service directly under the new account (device had no
 * service yet) or re-parents the existing walk-in-owned service to it
 * (audited HOTSPOT_DEVICE_CLAIM). Two guards keep the link honest:
 *   - only MAC-backed identities claim (IP/PORTAL fallbacks never link);
 *   - a service already owned by a real account is NEVER re-parented again —
 *     a second registration cannot steal another customer's device.
 * Without `owner` the behaviour is exactly the §21 walk-in rail: existing
 * services are reused, missing ones are created under the shared walk-in.
 */
export async function ensureWalkinProvision(
  identity: string,
  nasCode: string | null,
  owner?: WalkinOwner,
): Promise<{ serviceId: string; provisioned: boolean; claimed: boolean }> {
  let customer = await db.customer.findUnique({
    where: { code: HOTSPOT_WALKIN_CUSTOMER_CODE },
    include: { account: true },
  });
  if (!customer) {
    try {
      await db.customer.create({
        data: {
          code: HOTSPOT_WALKIN_CUSTOMER_CODE,
          name: "Hotspot Walk-in Customers",
          type: "COMMUNITY",
          notes: "Auto-provisioned parent record for hotspot captive-portal devices (one HOTSPOT service per device MAC).",
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err; // concurrent first visit — re-read below
    }
    customer = await db.customer.findUnique({
      where: { code: HOTSPOT_WALKIN_CUSTOMER_CODE },
      include: { account: true },
    });
  }
  let account = customer!.account;
  if (!account) {
    try {
      await db.customerAccount.create({
        data: { accountNumber: HOTSPOT_WALKIN_ACCOUNT_NUMBER, customerId: customer!.id, billingMode: "PREPAID" },
      });
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
    }
    account = await db.customerAccount.findUnique({ where: { customerId: customer!.id } });
  }

  const registeredNas = nasCode
    ? await db.nASDevice.findFirst({
        where: { OR: [{ code: nasCode.slice(0, 60) }, { ipAddress: nasCode.slice(0, 60) }] },
        select: { id: true, status: true },
      })
    : null;
  if (nasCode && (!registeredNas || registeredNas.status !== "ONLINE")) throw Object.assign(new Error("The requested hotspot NAS is not registered and online."), { code: "NAS_NOT_AVAILABLE", status: 422 });
  const existing = await db.service.findUnique({ where: { networkIdentity: identity } });
  if (existing) {
    if (existing.type !== "HOTSPOT" || existing.status !== "ACTIVE") throw Object.assign(new Error("This device is already registered to an incompatible or inactive service."), { code: "DEVICE_SERVICE_CONFLICT", status: 422 });
    if (registeredNas) {
      if (existing.nasDeviceId && existing.nasDeviceId !== registeredNas.id) throw Object.assign(new Error("This device is already bound to a different hotspot."), { code: "NAS_MISMATCH", status: 422 });
      if (!existing.nasDeviceId) {
        if (existing.customerAccountId !== account!.id) throw Object.assign(new Error("This device service must be assigned to its hotspot by an administrator."), { code: "NAS_BINDING_REQUIRED", status: 422 });
        await db.service.updateMany({ where: { id: existing.id, customerAccountId: account!.id, nasDeviceId: null, type: "HOTSPOT", status: "ACTIVE" }, data: { nasDeviceId: registeredNas.id } });
        const current = await db.service.findUnique({ where: { id: existing.id }, select: { nasDeviceId: true } });
        if (!current || current.nasDeviceId !== registeredNas.id) throw Object.assign(new Error("The device could not be safely bound to this hotspot."), { code: "NAS_BINDING_CONFLICT", status: 409 });
      }
    }
    // Registration claim: a walk-in-owned device service moves to the real
    // account. MAC-backed identities only; already-owned services stay put.
    // Guarded claim (sweep round 3): the plain update let two concurrent
    // registrations for the same MAC both pass the read and last-write-win;
    // only a service still owned by the walk-in account can move.
    if (owner && normalizeMac(identity) && existing.customerAccountId === account!.id) {
      const claimed = await db.service.updateMany({
        where: { id: existing.id, customerAccountId: account!.id },
        data: {
          customerAccountId: owner.accountId,
          nasDeviceId: existing.nasDeviceId ?? registeredNas?.id ?? null,
          notes: existing.notes
            ? `${existing.notes} Linked to a customer account via captive-portal self-registration.`
            : "Linked to a customer account via captive-portal self-registration.",
        },
      });
      if (claimed.count === 1) {
        const subscriptionsReparented = await db.subscription.updateMany({
          where: { serviceId: existing.id, customerAccountId: account!.id },
          data: { customerAccountId: owner.accountId },
        });
        const reparentedSubscriptions = await db.subscription.findMany({
          where: { serviceId: existing.id, customerAccountId: owner.accountId },
          select: { id: true },
        });
        await db.hotspotReconnectCredential.updateMany({
          where: { serviceId: existing.id, subscriptionId: { in: reparentedSubscriptions.map((s) => s.id) } },
          data: { revokedAt: new Date(), revocationReason: "CUSTOMER_ACCOUNT_CLAIM" },
        });
        await audit({
          actor: null,
          action: "HOTSPOT_DEVICE_CLAIM",
          entityType: "Service",
          entityId: existing.id,
          after: {
            device: identity,
            account: owner.accountNumber,
            serviceCode: existing.code,
            nas: nasCode,
            subscriptionsReparented: subscriptionsReparented.count,
            reconnectCredentialsRevoked: true,
            correlationId: newCorrelationId("hs"),
          },
          source: "captive_portal",
        });
        return { serviceId: existing.id, provisioned: false, claimed: true };
      }
      // Lost the claim race — the service already belongs to its new owner.
      return { serviceId: existing.id, provisioned: false, claimed: false };
    }
    // A public first redemption may bind an unclaimed walk-in device to the
    // NAS that served it. Never let a public voucher request rebind a service
    // already owned by a real customer.
    if (existing.customerAccountId === account!.id && !existing.nasDeviceId && registeredNas) {
      await db.service.updateMany({
        where: { id: existing.id, customerAccountId: account!.id, nasDeviceId: null },
        data: { nasDeviceId: registeredNas.id },
      });
    }
    return { serviceId: existing.id, provisioned: false, claimed: false };
  }

  // Service code shares the HFX-S- sequence; collision-recovering like every
  // other sequence allocation in the platform (P2002 → re-sync and retry).
  // Sweep round 3: the sequence is derived from the highest issued NUMERIC
  // suffix, not count()+1 — HFX-S codes are shared by every provisioning rail
  // and deletions leave gaps that count()+1 walked straight back into (five
  // collisions → permanent REF_EXHAUSTED provisioning outage, the exact bug
  // class §21 documented for customer registration).
  // §43: the max is derived over a PREFIX-SCOPED SCAN via maxNumericSuffix —
  // the old take-12 `code desc` window starves when non-numeric sibling codes
  // exist (57 live HFX-S-VERIFY-… rows sorted above every numeric code, all 12
  // window rows parseInt NaN → seq reset → REF_EXHAUSTED again, this time
  // breaking portal purchase/connect provisioning for NEW devices).
  for (let attempt = 0; attempt < 5; attempt++) {
    const recent = await db.service.findMany({
      where: { code: { startsWith: "HFX-S-" } },
      select: { code: true },
    });
    const lastSeq = maxNumericSuffix(recent, "HFX-S-");
    const seq = lastSeq + 1 + attempt;
    try {
      const svc = await db.service.create({
        data: {
          code: `HFX-S-${String(seq).padStart(4, "0")}`,
          customerAccountId: owner?.accountId ?? account!.id,
          type: "HOTSPOT",
          name: `Hotspot device ${identity}`,
          locationText: nasCode ? `Hotspot zone — ${nasCode}` : "Hotspot zone — unassigned",
          nasDeviceId: registeredNas?.id ?? null,
          networkIdentity: identity,
          status: "ACTIVE",
          installedAt: new Date(),
          notes: owner
            ? "Provisioned for a customer account at captive-portal self-registration."
            : "Auto-provisioned by the captive portal on first voucher activation.",
        },
      });
      return { serviceId: svc.id, provisioned: true, claimed: false };
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
      const raced = await db.service.findUnique({ where: { networkIdentity: identity } });
      if (raced) {
        // A concurrent first visit may have won on another NAS. Never return
        // that service to this request: doing so can consume a voucher against
        // the wrong POP before the later CHAP hand-back notices the mismatch.
        if (raced.type !== "HOTSPOT" || raced.status !== "ACTIVE" ||
            (registeredNas && raced.nasDeviceId !== registeredNas.id)) {
          throw Object.assign(new Error("This device was concurrently provisioned on a different or inactive hotspot."), { code: "NAS_BINDING_CONFLICT", status: 409 });
        }
        return { serviceId: raced.id, provisioned: false, claimed: false };
      }
    }
  }
  throw Object.assign(new Error("Could not allocate a unique service code"), { code: "REF_EXHAUSTED", status: 500 });
}

// ----------------------------------------------------------- connect (public)

export type HotspotConnectRequest = {
  code: string;
  mac?: string | null;
  ip?: string | null;
  nas?: string | null;
  dst?: string | null;
  /** CoovaChilli controller params — they win over the NAS row when present. */
  uamip?: string | null;
  uamport?: string | null;
};

export type HotspotPlanReceipt = {
  product: string;
  productCode: string;
  category: string;
  priceNaira: number;
  speedDownMbps: number | null;
  speedUpMbps: number | null;
  dataGb: number | null;
  validityLabel: string;
  expiresAt: string | null;
};

export type HotspotConnectResult = {
  outcome: ConnectOutcome;
  message: string;
  reconnected: boolean;
  code: string; // full code — the buyer needs it to re-authenticate on the NAS
  device: string;
  subscriptionReference: string | null;
  plan: HotspotPlanReceipt | null;
  redirect: NasRedirect;
};

/** Public-facing plan board entry — retail storefront fields only (no wholesale, no margins, no bounds). */
export function planBoardRow(p: {
  code: string; name: string; category: string; retailPrice: number;
  downloadKbps: number | null; uploadKbps: number | null;
  dataAllowanceMb: number | null; validityDays: number | null; validityHours: number | null; billingCycle: string | null;
  appScopeJson?: string | null;
}) {
  const validityLabel = p.validityHours
    ? `${p.validityHours}h access`
    : p.validityDays
      ? `${p.validityDays}-day plan`
      : p.billingCycle
        ? `${p.billingCycle.toLowerCase()} plan`
        : "plan";
  return {
    code: p.code,
    name: p.name,
    category: p.category,
    priceNaira: p.retailPrice / 100,
    speedDownMbps: p.downloadKbps ? Math.round(p.downloadKbps / 1024) : null,
    speedUpMbps: p.uploadKbps ? Math.round(p.uploadKbps / 1024) : null,
    dataGb: p.dataAllowanceMb ? Math.round(p.dataAllowanceMb / 1024) : null,
    validityLabel,
    // SOCIAL bundles disclose their app scope on the board (the walk-in must
    // know the bundle only powers these apps BEFORE paying).
    isSocial: p.category === "SOCIAL",
    apps: parseAppScope(p.appScopeJson).map((k) => SOCIAL_APPS[k].label),
  };
}

function maskCode(code: string): string {
  // keep the batch prefix + first segment; nothing else is auditable in clear
  return code.slice(0, 9) + "-".repeat(Math.max(0, code.length - 9));
}

/**
 * The captive-portal connect orchestration. Throws ApiError-shaped errors for
 * invalid input only — every business lifecycle outcome goes through
 * classifyVoucher so the UI can explain it (an expired code is a message,
 * not a 500).
 */
export async function connectVoucher(opts: HotspotConnectRequest): Promise<HotspotConnectResult> {
  const correlation = newCorrelationId("hs");
  const code = opts.code.trim().toUpperCase();
  if (!/^HFXV-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code)) {
    throw Object.assign(new Error("Voucher codes look like HFXV-1234-ABCD-5678 — check the code and try again."), { code: "INVALID_CODE", status: 422 });
  }

  // Production voucher redemption requires a registered NAS and canonical MAC.
  const normalizedMac = normalizeMac(opts.mac);
  if (!normalizedMac || !opts.nas?.trim()) throw Object.assign(new Error("Hotspot device or NAS context is incomplete. Reconnect to the Wi-Fi network and try again."), { code: "MISSING_NAS_CONTEXT", status: 422 });
  const nas = await db.nASDevice.findFirst({ where: { OR: [{ code: opts.nas.trim().slice(0, 60) }, { ipAddress: opts.nas.trim().slice(0, 60) }] } });
  if (!nas || nas.status !== "ONLINE" || (nas.vendor === "MIKROTIK" && !nas.hotspotAddress)) throw Object.assign(new Error("The requested hotspot NAS is not registered and online."), { code: "NAS_NOT_AVAILABLE", status: 422 });

  const voucher = await db.voucher.findUnique({
    where: { code },
    include: { subscription: true },
  });
  if (!voucher) {
    throw Object.assign(new Error("Code not recognised — check it against the receipt from your agent and try again."), { code: "INVALID_CODE", status: 404 });
  }
  const cls = classifyVoucher({
    ...voucher,
    subscription: voucher.subscription
      ? {
          ...voucher.subscription,
          remainingMb: voucher.subscription.dataAllowanceMb === null
            ? null
            : remainingMb(voucher.subscription),
        }
      : null,
  });
  if (cls.outcome !== "REDEEM" && cls.outcome !== "RECONNECT") {
    throw Object.assign(new Error(connectMessage(cls.outcome)), { code: cls.outcome, status: 422 });
  }

  const identity = normalizedMac;
  let subscriptionId = voucher.subscription?.id ?? null;
  let reconnected = false;
  let provisioned = false;

  if (cls.outcome === "REDEEM") {
    const walkin = await ensureWalkinProvision(identity, nas?.code ?? null);
    provisioned = walkin.provisioned;
    const redeemed = await redeemVoucher({
      code,
      serviceId: walkin.serviceId,
      actor: null,
      correlationId: correlation,
    });
    subscriptionId = redeemed.subscriptionId;
  } else {
    // BR-016 device binding: a redeemed code belongs to the device that used
    // it. The paper being thrown away and picked up by someone else must not
    // come online — same live code from a different device is an explained
    // refusal, never a free session. (BR-015 already guarantees the code
    // cannot be redeemed twice; this stops the SECOND device from riding the
    // first device's live subscription.)
    const bound = voucher.subscription?.serviceId
      ? await db.service.findUnique({
          where: { id: voucher.subscription.serviceId },
          include: { nasDevice: true },
        })
      : null;
    if (!bound || !voucherDeviceMatches(identity, bound.networkIdentity)) {
      await audit({
        actor: null,
        action: "HOTSPOT_DEVICE_MISMATCH",
        entityType: "Service",
        entityId: voucher.subscription!.serviceId,
        after: {
          voucher: maskCode(code),
          boundDevice: bound?.networkIdentity ?? null,
          attemptedDevice: identity,
          nas: nas?.code ?? null,
          correlationId: correlation,
        },
        source: "captive_portal",
      });
      throw Object.assign(new Error(connectMessage("DEVICE_MISMATCH")), { code: "DEVICE_MISMATCH", status: 422 });
    }
    if (!bound.nasDeviceId || !nas || bound.nasDeviceId !== nas.id ||
        !bound.nasDevice || bound.nasDevice.status !== "ONLINE") {
      await audit({
        actor: null,
        action: "HOTSPOT_NAS_MISMATCH",
        entityType: "Service",
        entityId: bound.id,
        after: {
          expectedNas: bound.nasDevice?.code ?? null,
          attemptedNas: nas?.code ?? null,
          correlationId: correlation,
        },
        source: "captive_portal",
      });
      throw Object.assign(new Error("This voucher is bound to a different or unavailable hotspot."), { code: "NAS_MISMATCH", status: 422 });
    }
    reconnected = true; // RECONNECT — no state change, BR-015 already consumed the code once
  }

  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId! },
    include: { product: true },
  });
  const plan: HotspotPlanReceipt | null = sub
    ? {
        product: sub.product.name,
        productCode: sub.product.code,
        category: sub.product.category,
        priceNaira: sub.priceAtPurchase / 100,
        speedDownMbps: (sub.speedSnapshotDl ?? sub.product.downloadKbps) ? Math.round((sub.speedSnapshotDl ?? sub.product.downloadKbps ?? 0) / 1024) || null : null,
        speedUpMbps: (sub.speedSnapshotUl ?? sub.product.uploadKbps) ? Math.round((sub.speedSnapshotUl ?? sub.product.uploadKbps ?? 0) / 1024) || null : null,
        dataGb: sub.dataAllowanceMb ? Math.round(sub.dataAllowanceMb / 1024) : null,
        validityLabel: sub.product.validityHours ? `${sub.product.validityHours}h access` : sub.product.validityDays ? `${sub.product.validityDays}-day plan` : "plan",
        expiresAt: sub.expiryTime ? sub.expiryTime.toISOString() : null,
      }
    : null;

  // Chilli trust gate (sweep round 3): the registered-NAS check runs server-side
  // before any hand-back URL is built. Untrusted uamip/uamport pairs are dropped
  // entirely — the redirect falls back to the NAS row (or NONE in the lab),
  // never to an attacker-chosen host.
  const uamipTrim = (opts.uamip ?? "").trim();
  const trustedHotspotEndpoint = nas.hotspotAddress?.trim() || nas.ipAddress;
  const uamipTrusted = chilliHandbackTrusted(
    uamipTrim,
    [trustedHotspotEndpoint],
    opts.uamport,
  );
  const redirect = buildNasRedirect({
    code,
    dst: opts.dst ?? null,
    nasIpAddress: trustedHotspotEndpoint,
    uamip: uamipTrusted ? opts.uamip : null,
    uamport: uamipTrusted ? opts.uamport : null,
  });

  await audit({
    actor: null,
    action: reconnected ? "HOTSPOT_RECONNECT" : "HOTSPOT_CONNECT",
    entityType: "Service",
    entityId: sub?.serviceId ?? "unknown-service",
    after: {
      voucher: maskCode(code),
      outcome: cls.outcome,
      provisioned,
      device: identity,
      nas: nas?.code ?? null,
      subscription: sub?.reference ?? null,
      correlationId: correlation,
    },
    source: "captive_portal",
  });

  return {
    outcome: cls.outcome,
    message: connectMessage(cls.outcome),
    reconnected,
    code,
    device: identity,
    subscriptionReference: sub?.reference ?? null,
    plan,
    redirect,
  };
}
