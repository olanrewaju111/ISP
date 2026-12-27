// Per-NAS §21 wiring generator (dev tooling only) — prints the exact,
// value-interpolated RouterOS paste block + FreeRADIUS client stanza for one
// NASDevice row, so a physical MikroTik box can be brought onto the platform
// without hand-editing generic snippets. Optionally registers the row first
// (--register) so the bench NAS exists before the acceptance driver runs.
//
// Usage:
//   bun scripts/dev/nas-wiring.ts --code NAS-BENCH-01 --register \
//       [--ip 127.0.0.1] [--hotspot-address 127.0.0.1:8080] [--site LAB] [--coa-port 3799]
//
//       [--api-base https://<nas-ip>] [--api-user hfx-api] (set NAS_API_SECRET in environment)
//   bun scripts/dev/nas-wiring.ts --code NAS-LKK-01            # print only
import { PrismaClient } from "../../src/lib/prisma-client";
import { isIP } from "node:net";
import { decryptNasSecret, encryptNasSecret } from "@/lib/nas-credentials";

const db = new PrismaClient();
if (process.env.NODE_ENV === "production") {
  throw new Error("scripts/dev/nas-wiring.ts is a lab tool; manage production NAS records through Admin → Network");
}

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const nasRadiusSecret = process.env.NAS_RADIUS_SECRET?.trim();
const nasApiSecret = process.env.NAS_API_SECRET?.trim();
if (!nasRadiusSecret || !/^[0-9a-fA-F]{64}$/.test(nasRadiusSecret)) {
  throw new Error("NAS_RADIUS_SECRET must be a 64-character hex secret supplied by the operator; no lab default is provided");
}
if (arg("api-base") && (!nasApiSecret || !arg("api-user"))) {
  throw new Error("--api-base requires NAS_API_SECRET and --api-user; provide the secret via environment, never argv");
}

const code = arg("code");
const requestedIp = arg("ip");
if (requestedIp && isIP(requestedIp) !== 4) throw new Error("--ip must be the bare IPv4 address observed by FreeRADIUS (no port or hostname)");
if (!code) {
  console.log("usage: bun scripts/dev/nas-wiring.ts --code NAS-BENCH-01 [--register --ip 127.0.0.1 --hotspot-address 127.0.0.1:8080 --site LAB --coa-port 3799 --api-base U --api-user U (NAS_API_SECRET from environment)]");
  process.exit(1);
}

// --register: create the bench row if missing (never silently overwrites an
// existing device — re-running with --register only backfills empty fields).
if (flag("register")) {
  const existing = await db.nASDevice.findUnique({ where: { code } });
  if (!existing) {
    const ip = arg("ip");
    if (!ip) throw new Error("--register for a new NAS requires an explicit --ip (bare IPv4 RADIUS source address)");
    const hotspotAddress = arg("hotspot-address");
    if (!hotspotAddress) throw new Error("--register for a MikroTik NAS requires --hotspot-address");
    if (isIP(ip) !== 4) throw new Error("--ip must be the bare IPv4 address observed by FreeRADIUS (no port or hostname)");
    const device = await db.nASDevice.create({
      data: {
        code,
        name: arg("name") ?? "Bench MikroTik (RouterOS sim)",
        vendor: "MIKROTIK",
        model: arg("model") ?? "hAP ax² (sim)",
        softwareVersion: arg("sw") ?? "7.14 (sim)",
        ipAddress: ip,
        hotspotAddress,
        site: arg("site") ?? "LAB",
        status: "ONLINE",
        capabilitiesJson: JSON.stringify({ coa: true, disconnect: true, api: Boolean(arg("api-base")), strictQuota: false, benchSim: true }),
        interimIntervalSec: 300,
        coaPort: Number(arg("coa-port") ?? 3799),
        coaSecret: encryptNasSecret(nasRadiusSecret, `${code}:coa`),
        apiBaseUri: arg("api-base") ?? null,
        apiUsername: arg("api-user") ?? null,
        apiSecret: nasApiSecret ? encryptNasSecret(nasApiSecret, `${code}:api`) : null,
        lastSeenAt: new Date(),
      },
    });
    console.log(`registered NAS row ${device.code} (id ${device.id}, ip ${device.ipAddress})`);
  } else {
    // backfill-only update: credentials the operator asked to set that are not on the row yet
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries({
      ipAddress: arg("ip"), hotspotAddress: arg("hotspot-address"), coaPort: arg("coa-port") ? Number(arg("coa-port")) : undefined,
      coaSecret: !existing.coaSecret && existing.vendor === "MIKROTIK" ? encryptNasSecret(nasRadiusSecret, `${code}:coa`) : undefined, apiBaseUri: arg("api-base"),
      apiUsername: arg("api-user"), apiSecret: nasApiSecret && !existing.apiSecret ? encryptNasSecret(nasApiSecret, `${code}:api`) : undefined,
    })) {
      if (v !== undefined && !(existing as Record<string, unknown>)[k]) patch[k] = v;
    }
    if (Object.keys(patch).length) await db.nASDevice.update({ where: { code }, data: patch });
    console.log(`NAS row ${code} exists${Object.keys(patch).length ? ` — backfilled ${Object.keys(patch).join(", ")}` : ""}`);
  }
}

const nas = await db.nASDevice.findUnique({ where: { code } });
if (!nas) {
  console.log(`no NAS row ${code} — run with --register first`);
  process.exit(1);
}
if (isIP(nas.ipAddress) !== 4) throw new Error(`NAS ${code} ipAddress must be a bare IPv4 RADIUS source address`);

// RouterOS uses the same /radius entry secret to authenticate incoming CoA.
const storedCoaSecret = decryptNasSecret(nas.coaSecret, `${nas.code}:coa`);
if (nas.vendor === "MIKROTIK" && storedCoaSecret !== nasRadiusSecret) {
  throw new Error(`MikroTik NAS ${nas.code}: encrypted coaSecret must equal NAS_RADIUS_SECRET; run with --register to backfill or rotate both together`);
}
const isBench = Boolean((JSON.parse(nas.capabilitiesJson || "{}") as Record<string, unknown>).benchSim);
const portal = (process.env.PORTAL_BASE_URL?.trim() || (isBench ? "http://127.0.0.1:3000" : "")).replace(/\/$/, "");
if (!portal) throw new Error("Set PORTAL_BASE_URL to the client-reachable portal origin for a physical NAS");
const portalUrl = new URL(portal);
if (portalUrl.username || portalUrl.password || portalUrl.pathname !== "/" || portalUrl.search || portalUrl.hash) {
  throw new Error("PORTAL_BASE_URL must be an origin only (no credentials, path, query or fragment)");
}
if (!isBench) {
  const host = portalUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host.endsWith(".localhost") ||
    (isIP(host) === 4 && host.startsWith("127.")) || (isIP(host) === 6 && host === "::1");
  if (portalUrl.protocol !== "https:" || loopback) {
    throw new Error("A physical NAS requires a client-reachable, non-loopback HTTPS PORTAL_BASE_URL; HTTP/loopback is bench-only");
  }
}
const radiusHost = process.env.RADIUS_HOST?.trim() || (isBench ? "127.0.0.1" : "");
if (!radiusHost || isIP(radiusHost) !== 4 || (!isBench && radiusHost.startsWith("127."))) {
  throw new Error("Set RADIUS_HOST to the FreeRADIUS server's reachable IPv4 address for a physical NAS; loopback is bench-only");
}
const production = !isBench;


const portalHost = new URL(portal).host;
const portalName = new URL(portal).hostname;
// Exact portal host only: never wildcard an entire registrable domain into the walled garden.
const publicHostIp = (process.env.HFX_PUBLIC_HOST_IP ?? "").trim();
if (publicHostIp && isIP(publicHostIp) !== 4) throw new Error("HFX_PUBLIC_HOST_IP must be a bare IPv4 address");
const mobileDnsAndGarden = publicHostIp
  ? `\n/ip dns static add name=${portalName} address=${publicHostIp} comment="MyWorldConnect captive portal" \\
/ip hotspot walled-garden add dst-host=${portalHost} disabled=no \\
/ip hotspot walled-garden add dst-host=${publicHostIp} dst-port=80 protocol=tcp disabled=no`
  : "";

console.log(`
── Physical MikroTik wiring for ${nas.code} (${nas.name}, ${nas.model ?? "?"}, ${nas.site}) ──────────────

1) RouterOS 7 paste block (SSH → /system note: values come from the ${nas.code} row):

/ip hotspot profile set [find] html-directory=flash/hotspot \\
    login-by=http-chap              # install the CHAP-aware login.html template
/ip hotspot walled-garden add dst-host=${portalHost} disabled=no
/ip hotspot walled-garden add dst-host=checkout.flutterwave.com disabled=no
/ip hotspot walled-garden add dst-host=api.flutterwave.com disabled=no${mobileDnsAndGarden}
/radius add service=hotspot address=${radiusHost} src-address=${nas.ipAddress} secret=${nasRadiusSecret} timeout=3000ms
/radius incoming set accept=yes port=${nas.coaPort}  # CoA/Disconnect listener
/ip firewall filter add chain=input action=accept protocol=udp src-address=${radiusHost} dst-port=${nas.coaPort} comment="myWorldConnect RADIUS CoA" place-before=0

# The platform's enforcement adapters also drive the box directly:
#   • RouterOS REST (MIKROTIK_API): create an API user and put it on the row
${nas.apiBaseUri
      ? `#       ✓ registered: apiBaseUri=${nas.apiBaseUri} user=${nas.apiUsername ?? "?"}`
      : `#       set NAS_API_SECRET in the protected environment, then run bun scripts/dev/nas-wiring.ts --code ${nas.code} --register --api-base https://<nas-ip> --api-user <user>`}
#   • RADIUS CoA (RADIUS_COA): shared secret + port on the row
${nas.coaSecret
      ? `#       ✓ registered: coaSecret «set» coaPort=${nas.coaPort}`
      : `#       coaSecret is the encrypted NAS_RADIUS_SECRET shared with RouterOS /radius`}

2) External portal login.html — current RouterOS HTTP-CHAP flow:
   Render the DB-managed template with: bun scripts/dev/render-mikrotik-hotspot-template.ts --code ${nas.code} --portal-origin ${portal} --output /tmp/${nas.code}-login.html; review and upload that generated file.
   Set NAS row hotspotAddress to the client-facing login address (${nas.hotspotAddress ?? "NOT SET"}); ipAddress remains the RADIUS source IP (${nas.ipAddress}).
   Keep login-by=http-chap. The portal computes the challenge response and POSTs to the registered NAS /login endpoint; do not use the old GET username/password URL.
   Add the portal hostname to the walled garden and ensure unauthenticated DNS/HTTPS access.

3) FreeRADIUS side — production clients are NOT pasted into clients.conf.
   The allowlist is generated from ONLINE NASDevice rows and encrypted credentials.
   After saving/updating this NAS in Admin, run:
     docker compose up -d --force-recreate radius-client-render
     docker compose restart freeradius
   Never copy shared secrets into source-controlled configuration.

4) Platform row (what the portal + enforcement dispatch read):
   code=${nas.code}  radiusIp=${nas.ipAddress}  hotspotAddress=${nas.hotspotAddress ?? "NOT SET"}  vendor=${nas.vendor}  status=${nas.status}
   coaPort=${nas.coaPort}  coaSecret=${nas.coaSecret ? "«set»" : "—"}  api=${nas.apiBaseUri ? `${nas.apiBaseUri} (user ${nas.apiUsername ?? "?"})` : "—"}
   interim=${nas.interimIntervalSec}s

${production
      ? "5) GO-LIVE: rotate every lab secret above (NAS↔FreeRADIUS, CoA, API user), pin the real NAS address, serve the portal over HTTPS, and keep Flutterwave hosts in the walled garden only for the checkout hop."
      : "5) Bench row — secrets are supplied by the operator; rotate before pointing real hardware at the platform."}
`);
await db.$disconnect();
