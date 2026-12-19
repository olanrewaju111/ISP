/**
 * Database-backed hotspot recovery acceptance test.
 *
 * Run only against a disposable/staging database with a pre-provisioned,
 * verified customer portal user and an ACTIVE HOTSPOT service on an ONLINE
 * MikroTik NAS with hotspotAddress configured:
 *
 *   HOTSPOT_RECOVERY_TEST_EMAIL=... HOTSPOT_RECOVERY_TEST_MAC=... \
 *   HOTSPOT_CREDENTIAL_ENCRYPTION_KEY=<64 hex chars> \
 *   HOTSPOT_RECOVERY_PEPPER=<32+ bytes> bun scripts/dev/verify-hotspot-recovery.ts
 *
 * The script creates a one-time test challenge and rotates the selected
 * service's device credential. Never point it at production.
 */
import { PrismaClient } from "@prisma/client";
import {
  completeHotspotRecovery,
  hotspotRecoveryCodeDigest,
  verifyHotspotDeviceCredential,
} from "@/lib/hotspot-recovery";
import { routerOsChapResponse } from "@/lib/hotspot-chap";

const db = new PrismaClient();
const BASE = process.env.HOTSPOT_RECOVERY_TEST_BASE_URL ?? "http://127.0.0.1:3000";
const email = (process.env.HOTSPOT_RECOVERY_TEST_EMAIL ?? "").trim().toLowerCase();
const mac = (process.env.HOTSPOT_RECOVERY_TEST_MAC ?? "").trim();
const code = "731942"; // fixed only in this disposable integration harness

function assert(label: string, condition: unknown, detail?: unknown): asserts condition {
  if (!condition) throw new Error(`FAIL: ${label}${detail === undefined ? "" : " — " + JSON.stringify(detail)}`);
  console.log(`PASS: ${label}`);
}

async function main() {
  if (!email || !mac) throw new Error("HOTSPOT_RECOVERY_TEST_EMAIL and HOTSPOT_RECOVERY_TEST_MAC are required");
  if (!/^[0-9a-f]{64}$/i.test(process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY ?? "")) {
    throw new Error("HOTSPOT_CREDENTIAL_ENCRYPTION_KEY must be 64 hexadecimal characters");
  }
  if (Buffer.byteLength(process.env.HOTSPOT_RECOVERY_PEPPER ?? "") < 32) {
    throw new Error("HOTSPOT_RECOVERY_PEPPER must be at least 32 bytes");
  }

  const user = await db.customerPortalUser.findUnique({ where: { email } });
  assert("verified active portal user exists", Boolean(user && user.status === "ACTIVE" && user.contactVerified));
  const service = await db.service.findFirst({
    where: {
      networkIdentity: mac.toUpperCase().replaceAll("-", ":"),
      customerAccountId: user!.customerAccountId,
      type: "HOTSPOT",
      status: "ACTIVE",
      account: { status: "ACTIVE", customer: { status: "ACTIVE" } },
      nasDevice: { vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: { not: null } },
    },
    include: { nasDevice: true },
  });
  assert("eligible active hotspot service is attached to an online MikroTik NAS", Boolean(service?.nasDevice?.hotspotAddress));

  const previous = await db.hotspotDeviceCredential.findMany({
    where: { serviceId: service!.id, deviceMac: service!.networkIdentity, revokedAt: null },
    select: { id: true },
  });

  const challenge = await db.hotspotRecoveryChallenge.create({
    data: {
      portalUserId: user!.id,
      serviceId: service!.id,
      deviceMac: service!.networkIdentity,
      codeDigest: hotspotRecoveryCodeDigest(code),
      expiresAt: new Date(Date.now() + 10 * 60_000),
    },
  });

  const concurrent = await Promise.allSettled([
    completeHotspotRecovery(email, mac, code),
    completeHotspotRecovery(email, mac, code),
  ]);
  const successes = concurrent.filter((r): r is PromiseFulfilledResult<{ username: string; password: string }> => r.status === "fulfilled");
  assert("concurrent OTP verification rotates credentials exactly once", successes.length === 1, concurrent.map(r => r.status));
  const issued = successes[0].value;

  const oldRows = previous.length
    ? await db.hotspotDeviceCredential.findMany({ where: { id: { in: previous.map(p => p.id) } }, select: { revokedAt: true } })
    : [];
  assert("all previously active device credentials are revoked", oldRows.every(row => row.revokedAt !== null));

  const pap = await verifyHotspotDeviceCredential(issued.username, issued.password, mac);
  assert("recovered credential validates with PAP password verification", Boolean(pap && pap.password === issued.password));
  const chap = await verifyHotspotDeviceCredential(issued.username, null, mac);
  assert("recovered credential can be retrieved only for CHAP verification", Boolean(chap && chap.password === issued.password));

  const chapIdHex = "01";
  const chapChallengeHex = "00112233445566778899aabbccddeeff";
  const response = routerOsChapResponse({ password: issued.password, chapIdHex, chapChallengeHex });
  const handback = await fetch(`${BASE}/api/hotspot/mikrotik/handback`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.241" },
    body: JSON.stringify({
      credentialUsername: issued.username,
      credentialPassword: issued.password,
      mac,
      nas: service!.nasDevice!.code,
      chapIdHex,
      chapChallengeHex,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await handback.json().catch(() => ({})) as { data?: { actionUrl?: string; username?: string; password?: string } };
  assert("RouterOS recovery CHAP handback accepts the rotated credential", handback.status === 200, { status: handback.status });
  assert("CHAP handback targets the registered NAS and returns the expected challenge response",
    payload.data?.username === issued.username &&
    payload.data?.actionUrl === `http://${service!.nasDevice!.hotspotAddress}/login` &&
    payload.data?.password === response);

  const stored = await db.hotspotDeviceCredential.findUnique({ where: { username: issued.username } });
  assert("new credential is persisted and not revoked", Boolean(stored && !stored.revokedAt));
  console.log("Recovery integration checks completed. Credential values were not printed.");
  // Retain the challenge/credential in the disposable lab for RADIUS wire tests.
  void challenge;
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
