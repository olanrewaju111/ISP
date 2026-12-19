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
  decryptHotspotDevicePassword,
  hotspotRecoveryCodeDigest,
  verifyHotspotDeviceCredential,
} from "@/lib/hotspot-recovery";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import { dispatchEnforcement } from "@/lib/gateway";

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
      nasDevice: { vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: { not: null }, apiBaseUri: null },
    },
    include: { nasDevice: true },
  });
  assert("eligible active hotspot service is attached to an online MikroTik NAS", Boolean(service?.nasDevice?.hotspotAddress));

  const previous = await db.hotspotDeviceCredential.findMany({
    where: { serviceId: service!.id, deviceMac: service!.networkIdentity, revokedAt: null },
    select: { id: true, username: true, encryptedPassword: true },
  });

  const previousPasswords = previous.map((row) => ({
    username: row.username,
    password: decryptHotspotDevicePassword(row.encryptedPassword),
  }));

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

  // Optional full RADIUS/Accounting wire leg. Point this only at the local
  // mikrotik-nas-sim configured for the selected NAS row and FreeRADIUS lab.
  const nasSimUrl = process.env.HOTSPOT_RECOVERY_TEST_NAS_SIM_URL;
  if (nasSimUrl) {
    const sim = new URL(nasSimUrl);
    assert("NAS simulator URL matches the registered hotspot address", sim.host === service!.nasDevice!.hotspotAddress);
    const loginUrl = (username: string, password: string) => {
      const url = new URL("/login", sim);
      url.searchParams.set("username", username);
      url.searchParams.set("password", password);
      url.searchParams.set("mac", mac);
      return url;
    };
    const wireLogin = await fetch(loginUrl(issued.username, issued.password), { signal: AbortSignal.timeout(20_000) });
    const wireBody = await wireLogin.json().catch(() => ({})) as { authenticated?: boolean };
    assert("recovered credential completes a real PAP Access-Request through the NAS simulator and FreeRADIUS",
      wireLogin.status === 200 && wireBody.authenticated === true, { status: wireLogin.status });

    if (previousPasswords.length) {
      const old = previousPasswords[0];
      const oldLogin = await fetch(loginUrl(old.username, old.password), { signal: AbortSignal.timeout(20_000) });
      assert("revoked pre-recovery credential is rejected by the RADIUS wire path", oldLogin.status === 403, { status: oldLogin.status });
    }

    let session = null as Awaited<ReturnType<typeof db.radiusSession.findFirst>>;
    for (let attempt = 0; attempt < 20; attempt++) {
      session = await db.radiusSession.findFirst({
        where: { username: issued.username, nasDeviceId: service!.nasDeviceId },
        orderBy: { startedAt: "desc" },
      });
      if (session?.status === "ACTIVE") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert("recovered RADIUS credential creates an ACTIVE accounting session", Boolean(session?.status === "ACTIVE"));
    let interim = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      interim = await db.radiusAccounting.findFirst({ where: { sessionId: session!.id, eventType: "INTERIM" } });
      if (interim) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert("recovered session receives an Accounting-Interim update", Boolean(interim));

    const disconnect = await dispatchEnforcement({
      operation: "DISCONNECT",
      nasDeviceId: service!.nasDeviceId!,
      networkIdentity: mac,
      sessionKey: session!.sessionKey,
      detail: "Hotspot recovery acceptance cleanup",
    });
    assert("recovered session disconnects through RADIUS CoA", disconnect.status === "SUCCESS" && disconnect.adapter === "RADIUS_COA", disconnect);
    let stopped = null as Awaited<ReturnType<typeof db.radiusSession.findFirst>>;
    for (let attempt = 0; attempt < 20; attempt++) {
      stopped = await db.radiusSession.findUnique({ where: { id: session!.id } });
      if (stopped?.status === "STOPPED") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert("recovered session receives Accounting-Stop", stopped?.status === "STOPPED");
  } else {
    console.log("SKIP: RADIUS PAP/accounting wire checks — set HOTSPOT_RECOVERY_TEST_NAS_SIM_URL to the lab NAS simulator URL.");
  }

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
