import { createHash, createHmac, randomUUID } from "node:crypto";
import { logEvent } from "@/lib/observability";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { dispatchOtp } from "@/lib/otp-delivery";
import { dispatchEnforcement } from "@/lib/gateway";
import { normalizeMac } from "@/lib/hotspot";
import { isPrivateIpv4 } from "@/lib/url-guard";
import { remainingMb } from "@/lib/rollover";
import { selectActiveEntitlement } from "@/lib/subscription-entitlement";
import { enforceRateLimitStrict } from "@/lib/rate-limit";
import {
  digestHotspotRecoveryCode, HOTSPOT_RECOVERY_MAX_ATTEMPTS, HOTSPOT_RECOVERY_TTL_MS, newHotspotRecoveryCode, recoveryCodeMatches,
  issueReconnectCredential, encryptReconnectSecret, HOTSPOT_RECONNECT_COOKIE,
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
} from "@/lib/hotspot-credentials";

export function recoveryChallengeUsable(
  challenge: { expiresAt: Date; consumedAt: Date | null; attempts: number },
  now = new Date(),
): boolean {
  return challenge.consumedAt === null &&
    Number.isFinite(challenge.expiresAt.getTime()) &&
    challenge.expiresAt.getTime() > now.getTime() &&
    Number.isInteger(challenge.attempts) &&
    challenge.attempts >= 0 &&
    challenge.attempts < HOTSPOT_RECOVERY_MAX_ATTEMPTS;
}

export function recoveryResendCooldownOpen(
  challenge: { createdAt: Date },
  now = new Date(),
  cooldownMs = 60_000,
): boolean {
  const createdAt = challenge.createdAt?.getTime();
  return Number.isFinite(createdAt) && Number.isFinite(now.getTime()) &&
    Number.isSafeInteger(cooldownMs) && cooldownMs >= 0 &&
    now.getTime() - createdAt >= cooldownMs;
}

export function recoveryDeviceMatches(storedMac: string, presentedMac: string): boolean {
  const stored = normalizeMac(storedMac);
  const presented = normalizeMac(presentedMac);
  return Boolean(stored && presented && stored === presented);
}

export function recoverySessionDisconnectAdapter(
  nas: { coaSecret: string | null; apiBaseUri: string | null; apiUsername: string | null; apiSecret: string | null } | null | undefined,
  acctSessionId: string | null | undefined,
): "RADIUS_COA" | "MIKROTIK_API" | null {
  if (nas?.coaSecret && acctSessionId?.trim()) return "RADIUS_COA";
  if (nas?.apiBaseUri && nas.apiUsername && nas.apiSecret) return "MIKROTIK_API";
  return null;
}

export function recoveryNasEligible(nas: { vendor: string; status: string; hotspotAddress: string | null } | null | undefined): boolean {
  if (!nas || nas.vendor !== "MIKROTIK" || nas.status !== "ONLINE" || !nas.hotspotAddress) return false;
  const match = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/.exec(nas.hotspotAddress.trim());
  if (!match) return false;
  const host = match[1];
  const port = match[2] ? Number(match[2]) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;

  const octets = host.split(".").map(Number);
  const validIpv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) &&
    octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255);
  if (validIpv4) {
    const [a, b, c, d] = octets;
    const rfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    const networkOrBroadcast =
      (a === 10 && ((b === 0 && c === 0 && d === 0) || (b === 255 && c === 255 && d === 255))) ||
      (a === 172 && b === 16 && c === 0 && d === 0) ||
      (a === 172 && b === 31 && c === 255 && d === 255) ||
      (a === 192 && b === 168 && c === 0 && d === 0) ||
      (a === 192 && b === 168 && c === 255 && d === 255);
    const privateAddress = rfc1918 && !networkOrBroadcast && isPrivateIpv4(host);
    const labLoopback = process.env.NODE_ENV !== "production" && a === 127 && Boolean(match[2]) && isPrivateIpv4(host);
    return privateAddress || labLoopback;
  }

  // Admin validation also permits internal myWorldConnect hostnames. Recovery
  // must accept the same canonical endpoint form, including an optional port,
  // while rejecting public names, empty labels and malformed DNS labels.
  const labels = host.toLowerCase().split(".");
  return host.length <= 253 &&
    labels.length >= 3 &&
    labels.every((label) => label.length >= 1 && label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) &&
    host.toLowerCase().endsWith(".int.heedfx.com");
}

const pepper = () => {
  const value = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? "";
  if (value.length < 32) throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  return value;
};
const contactDigest = (email: string) => createHmac("sha256", pepper()).update(`hotspot-contact:v1:${email.toLowerCase()}`).digest("hex");
const ipDigest = (ip: string) => createHmac("sha256", pepper()).update(`hotspot-ip:v1:${ip}`).digest("hex");

export function recoveryDisconnectJobRequeuePatch(status: string, now = new Date()) {
  if (status !== "ESCALATED") return null;
  return {
    status: "PENDING",
    attempts: 0,
    maxAttempts: 8,
    nextAttemptAt: now,
    lastAttemptAt: null,
    resolvedAt: null,
    lastError: null,
  } as const;
}

export function recoveryFailureConsumesAttempt(requesterIpHash: string | null | undefined, presentedIp: string): boolean {
  // Legacy rows without a requester hash remain fail-closed. For current
  // challenges, only the IP that initiated delivery can consume the shared
  // challenge attempt budget; remote wrong-code probes cannot lock out the
  // legitimate recipient. A correct code remains valid across network changes.
  return !requesterIpHash || requesterIpHash === ipDigest(presentedIp);
}

/**
 * Revoke the authorization record first, then disconnect any live NAS session.
 * If no real adapter/session identifier exists, record a FAILED enforcement
 * attempt instead of pretending that a database revocation killed live traffic.
 */
async function enqueueRecoveryDisconnectJob(input: {
  subscriptionId: string;
  nasDeviceId: string;
  username: string;
  acctSessionId?: string | null;
  deviceMac?: string | null;
}): Promise<void> {
  const sessionKey = input.acctSessionId?.trim() || input.username;
  const idempotencyKey = `hotspot-recovery:${input.nasDeviceId}:${sessionKey}`.slice(0, 190);
  await db.hotspotDisconnectJob.upsert({
    where: { idempotencyKey },
    create: {
      idempotencyKey,
      subscriptionId: input.subscriptionId,
      nasDeviceId: input.nasDeviceId,
      username: input.username,
      acctSessionId: input.acctSessionId || null,
      deviceMac: input.deviceMac || null,
      sourceReference: `HOTSPOT_RECOVERY:${input.username}`.slice(0, 120),
      status: "PENDING",
      attempts: 0,
      maxAttempts: 8,
      nextAttemptAt: new Date(),
    },
    // Preserve active and confirmed work. An escalated job is eligible for
    // a fresh retry only when a new recovery attempt has independently failed.
    update: {},
  });
  const requeue = recoveryDisconnectJobRequeuePatch("ESCALATED");
  if (requeue) {
    await db.hotspotDisconnectJob.updateMany({
      where: { idempotencyKey, status: "ESCALATED" },
      data: requeue,
    });
  }
}

export async function disconnectHotspotCredentialSessions(usernames: string[]): Promise<{ disconnected: number; pending: number }> {
  if (!usernames.length) return { disconnected: 0, pending: 0 };
  const credentials = await db.hotspotReconnectCredential.findMany({
    where: { username: { in: usernames } },
    select: { id: true, username: true, deviceMac: true, nasDeviceId: true, subscriptionId: true, lastUsedAt: true },
  });
  const sessions = await db.radiusSession.findMany({
    where: { username: { in: usernames } },
    select: { id: true, username: true, subscriptionId: true, nasDeviceId: true, acctSessionId: true, status: true },
  });
  let disconnected = 0;
  let pending = 0;

  for (const credential of credentials) {
    const credentialSessions = sessions.filter((row) => row.username === credential.username);
    const matchingSessions = credentialSessions.filter((row) => row.status === "ACTIVE" || row.status === "STALE");
    const nasId = matchingSessions[0]?.nasDeviceId ?? credential.nasDeviceId;
    if (!nasId) {
      if (credential.lastUsedAt && Date.now() - credential.lastUsedAt.getTime() < 5 * 60_000) {
        await db.enforcementLog.create({
          data: {
            subscriptionId: credential.subscriptionId,
            nasDeviceId: null,
            operation: "DISCONNECT",
            adapter: "RADIUS_COA",
            status: "FAILED",
            attempts: 1,
            detail: "Credential was recently used but has no bound NAS identifier for session disconnect.",
          },
        });
        pending++;
      }
      continue;
    }
    const nas = await db.nASDevice.findUnique({
      where: { id: nasId },
      select: { coaSecret: true, apiBaseUri: true, apiUsername: true, apiSecret: true },
    });
    const apiReady = Boolean(nas?.apiBaseUri && nas.apiUsername && nas.apiSecret);

    // Accounting Start can race the revocation immediately after Access-Accept.
    // If the credential was just used but its session row has not arrived yet,
    // use the registered RouterOS API by the bound MAC where configured.
    if (!matchingSessions.length) {
      if (credentialSessions.some((row) => row.status === "STOPPED")) continue;
      const recentlyUsed = Boolean(credential.lastUsedAt && Date.now() - credential.lastUsedAt.getTime() < 5 * 60_000);
      if (!recentlyUsed) continue;
      if (apiReady) {
        const outcome = await dispatchEnforcement({
          subscriptionId: credential.subscriptionId,
          nasDeviceId: credential.nasDeviceId,
          operation: "DISCONNECT",
          adapter: "MIKROTIK_API",
          detail: "Disconnect recently authorized hotspot device after credential revocation",
          disconnectTarget: { kind: "HOTSPOT_MAC", value: credential.deviceMac },
          correlationId: `hotspot-revoke-${credential.id}`,
          attemptNumber: 1,
        });
        if (outcome.status === "SUCCESS" && outcome.adapter !== "SIMULATED") disconnected++;
        else {
          await enqueueRecoveryDisconnectJob({
            subscriptionId: credential.subscriptionId,
            nasDeviceId: credential.nasDeviceId!,
            username: credential.username,
            deviceMac: credential.deviceMac,
          });
          pending++;
        }
      } else {
        await db.enforcementLog.create({
          data: {
            subscriptionId: credential.subscriptionId,
            nasDeviceId: credential.nasDeviceId,
            operation: "DISCONNECT",
            adapter: "RADIUS_COA",
            status: "FAILED",
            attempts: 1,
            correlationId: `hotspot-revoke-${credential.id}`,
            durationMs: 0,
            detail: "Credential was recently used but Accounting-Start is not present and no RouterOS API adapter is configured.",
          },
        });
        await enqueueRecoveryDisconnectJob({
          subscriptionId: credential.subscriptionId,
          nasDeviceId: credential.nasDeviceId!,
          username: credential.username,
          deviceMac: credential.deviceMac,
        });
        pending++;
      }
      continue;
    }

    for (const session of matchingSessions) {
      // Each accounting session owns its own NAS. A credential may have
      // sessions on several routers, so never reuse the first session's NAS
      // adapter for every disconnect.
      const sessionNas = session.nasDeviceId ? await db.nASDevice.findUnique({
        where: { id: session.nasDeviceId },
        select: { coaSecret: true, apiBaseUri: true, apiUsername: true, apiSecret: true },
      }) : null;
      const adapter = recoverySessionDisconnectAdapter(sessionNas, session.acctSessionId);
      const coaReady = adapter === "RADIUS_COA";
      const apiReady = adapter === "MIKROTIK_API";
      if (!coaReady && !apiReady) {
        await db.enforcementLog.create({
          data: {
            subscriptionId: session.subscriptionId,
            nasDeviceId: session.nasDeviceId,
            operation: "DISCONNECT",
            adapter: "RADIUS_COA",
            status: "FAILED",
            attempts: 1,
            detail: "Reconnect credential revoked, but no live CoA session identifier or configured RouterOS API adapter is available.",
          },
        });
        await enqueueRecoveryDisconnectJob({
          subscriptionId: session.subscriptionId ?? credential.subscriptionId,
          nasDeviceId: session.nasDeviceId,
          username: session.username,
          acctSessionId: session.acctSessionId,
          deviceMac: credential.deviceMac,
        });
        pending++;
        continue;
      }
      const outcome = await dispatchEnforcement({
        subscriptionId: session.subscriptionId ?? undefined,
        nasDeviceId: session.nasDeviceId,
        operation: "DISCONNECT",
        adapter: adapter as "RADIUS_COA" | "MIKROTIK_API",
        detail: "Disconnect active session after hotspot reconnect credential revocation",
        correlationId: `hotspot-revoke-${credential.id}-${session.id}`,
        attemptNumber: 1,
        radiusUserName: coaReady ? session.username : undefined,
        acctSessionId: coaReady ? session.acctSessionId ?? undefined : undefined,
        disconnectTarget: coaReady
          ? undefined
          : { kind: "HOTSPOT_USERNAME", value: session.username },
      });
      if (outcome.status === "SUCCESS" && outcome.adapter !== "SIMULATED") disconnected++;
      else {
        await enqueueRecoveryDisconnectJob({
          subscriptionId: session.subscriptionId ?? credential.subscriptionId,
          nasDeviceId: session.nasDeviceId,
          username: session.username,
          acctSessionId: session.acctSessionId,
          deviceMac: credential.deviceMac,
        });
        pending++;
      }
    }
  }
  return { disconnected, pending };
}

/**
 * Retry durable disconnect jobs created by refund reconciliation. A job is
 * confirmed only after a real CoA Disconnect-ACK or a real RouterOS REST
 * observation that the session is absent. Simulated adapter success is never
 * accepted. Call from a protected scheduler; retries are bounded and escalate.
 */
export async function runHotspotDisconnectJobProcessor(limit = 25): Promise<{
  claimed: number; confirmed: number; retried: number; escalated: number;
}> {
  const runId = randomUUID();
  const started = Date.now();
  logEvent("info", "worker", "hotspot.disconnect.started", { runId, requestedLimit: limit });
  const now = new Date();
  const staleLeaseBefore = new Date(now.getTime() - 5 * 60_000);
  const jobs = await db.hotspotDisconnectJob.findMany({
    where: {
      OR: [
        { status: { in: ["PENDING", "RETRYING"] }, nextAttemptAt: { lte: now } },
        { status: "PROCESSING", lastAttemptAt: { lt: staleLeaseBefore } },
      ],
    },
    orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
    take: Math.max(1, Math.min(100, Math.floor(limit))),
  });
  const result = { claimed: 0, confirmed: 0, retried: 0, escalated: 0 };
  for (const job of jobs) {
    const claim = await db.hotspotDisconnectJob.updateMany({
      where: {
        id: job.id, status: job.status, attempts: job.attempts,
        ...(job.status === "PROCESSING"
          ? { lastAttemptAt: job.lastAttemptAt }
          : { nextAttemptAt: { lte: now } }),
      },
      data: { status: "PROCESSING", attempts: { increment: 1 }, lastAttemptAt: now },
    });
    if (claim.count !== 1) continue;
    result.claimed++;
    logEvent("info", "worker", "hotspot.disconnect.job_claimed", { runId, jobId: job.id, attempt: job.attempts + 1 });
    let failure: string | null = null;
    let successfulAdapter: string | undefined;
    let enforcementLogPersisted = true;
    try {
      // A prior Disconnect-ACK may have been received just before the worker
      // crashed. If the corresponding accounting session is now STOPPED, treat
      // that durable NAS accounting evidence as completion instead of sending a
      // duplicate Disconnect-Request that the NAS may NAK as session-not-found.
      if (job.acctSessionId && job.nasDeviceId) {
        const stopped = await db.radiusSession.findFirst({
          where: {
            username: job.username, nasDeviceId: job.nasDeviceId,
            acctSessionId: job.acctSessionId, status: "STOPPED",
          },
          select: { id: true },
        });
        if (stopped) {
          await db.enforcementLog.create({
            data: {
              subscriptionId: job.subscriptionId,
              nasDeviceId: job.nasDeviceId,
              operation: "DISCONNECT",
              adapter: "RADIUS_ACCOUNTING",
              status: "SUCCESS",
              detail: "Accounting-Stop confirmed the session ended; duplicate Disconnect-Request suppressed",
              attempts: job.attempts + 1,
              correlationId: `hotspot-disconnect-${job.id}`,
              durationMs: 0,
            },
          });
          await db.hotspotDisconnectJob.updateMany({
            where: { id: job.id, status: "PROCESSING" },
            data: { status: "CONFIRMED", resolvedAt: new Date(), lastError: null },
          });
          result.confirmed++;
          logEvent("info", "worker", "hotspot.disconnect.job_confirmed", { runId, jobId: job.id, evidence: "accounting_stop" });
          continue;
        }
      }
      const nas = job.nasDeviceId ? await db.nASDevice.findUnique({
        where: { id: job.nasDeviceId },
        select: { coaSecret: true, apiBaseUri: true, apiUsername: true, apiSecret: true },
      }) : null;
      let outcome: Awaited<ReturnType<typeof dispatchEnforcement>>;
      if (nas?.coaSecret && job.acctSessionId && job.nasDeviceId) {
        successfulAdapter = "RADIUS_COA";
        outcome = await dispatchEnforcement({
          subscriptionId: job.subscriptionId ?? undefined, nasDeviceId: job.nasDeviceId,
          operation: "DISCONNECT", adapter: "RADIUS_COA",
          radiusUserName: job.username, acctSessionId: job.acctSessionId,
          detail: `Refund ${job.sourceReference}: retry hotspot Disconnect-Request`,
          correlationId: `hotspot-disconnect-${job.id}`,
          attemptNumber: job.attempts + 1,
        });
      } else if (nas?.apiBaseUri && nas.apiUsername && nas.apiSecret && job.nasDeviceId) {
        successfulAdapter = "MIKROTIK_API";
        outcome = await dispatchEnforcement({
          subscriptionId: job.subscriptionId ?? undefined, nasDeviceId: job.nasDeviceId,
          operation: "DISCONNECT", adapter: "MIKROTIK_API",
          disconnectTarget: { kind: "HOTSPOT_USERNAME", value: job.username },
          detail: `Refund ${job.sourceReference}: retry RouterOS HotSpot disconnect`,
          correlationId: `hotspot-disconnect-${job.id}`,
          attemptNumber: job.attempts + 1,
        });
      } else {
        throw new Error("No real NAS disconnect adapter or matching live-session identifier is configured");
      }
      enforcementLogPersisted = outcome.logPersisted !== false;
      if (outcome.status !== "SUCCESS" || outcome.adapter === "SIMULATED") {
        throw new Error(outcome.detail || "NAS did not confirm disconnect");
      }
    } catch {
      // Do not persist arbitrary transport/provider exception messages; they
      // can contain NAS URLs, subscriber identifiers or response fragments.
      failure = "NAS enforcement failed; inspect structured worker diagnostics for this job";
    }
    if (!failure) {
      await db.hotspotDisconnectJob.updateMany({
        where: { id: job.id, status: "PROCESSING" },
        data: {
          status: "CONFIRMED",
          resolvedAt: new Date(),
          lastError: enforcementLogPersisted ? null : "NAS confirmed disconnect, but EnforcementLog persistence failed; inspect ENFORCEMENT_LOG_PERSISTENCE_FAILED server event.",
        },
      });
      result.confirmed++;
      logEvent("info", "worker", "hotspot.disconnect.job_confirmed", { runId, jobId: job.id, adapter: successfulAdapter ?? "unknown" });
      continue;
    }
    const attempts = job.attempts + 1;
    const escalated = attempts >= job.maxAttempts;
    const delayMinutes = [1, 5, 15, 60, 240, 720, 1440, 1440][Math.min(attempts - 1, 7)];
    await db.hotspotDisconnectJob.updateMany({
      where: { id: job.id, status: "PROCESSING" },
      data: {
        status: escalated ? "ESCALATED" : "RETRYING",
        nextAttemptAt: new Date(Date.now() + delayMinutes * 60_000),
        lastError: failure,
      },
    });
    if (escalated) result.escalated++; else result.retried++;
    logEvent(escalated ? "error" : "warn", "worker", escalated ? "hotspot.disconnect.job_escalated" : "hotspot.disconnect.job_retry_scheduled", {
      runId, jobId: job.id, attempt: attempts, maxAttempts: job.maxAttempts,
      errorName: "EnforcementFailure", nextAttemptInMinutes: delayMinutes,
    });
  }
  logEvent("info", "worker", "hotspot.disconnect.completed", { runId, durationMs: Date.now() - started, found: jobs.length, ...result });
  return result;
}

export const HOTSPOT_RECOVERY_GENERIC = {
  accepted: true,
  message: "If the account and active hotspot subscription match, use any current verification code sent to its verified contact. If no code is available, request another after the current code expires.",
};

/**
 * Start a recovery challenge only for an active voucher subscription owned by
 * a verified customer portal identity. The public response is intentionally
 * identical for missing, inactive, unverified and eligible references.
 */
export async function requestHotspotRecovery(input: {
  subscriptionReference: string;
  email: string;
  ip: string;
}): Promise<typeof HOTSPOT_RECOVERY_GENERIC & { devVerificationCode?: string }> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !/^HFX-SUB-[A-Z0-9-]{3,32}$/i.test(input.subscriptionReference)) {
    return HOTSPOT_RECOVERY_GENERIC;
  }

  const sub = await db.subscription.findUnique({
    where: { reference: input.subscriptionReference.toUpperCase() },
    include: {
      account: { include: { customer: true, portalUser: true } },
      service: true,
    },
  });
  const now = new Date();
  const portalUser = sub?.account.portalUser;
  const boundMac = sub ? normalizeMac(sub.service.networkIdentity) : null;
  const eligible = Boolean(
    sub && sub.source === "VOUCHER" && sub.voucherId &&
    sub.status === "ACTIVE" && (!sub.expiryTime || sub.expiryTime > now) &&
    sub.service.type === "HOTSPOT" && sub.service.status === "ACTIVE" && sub.service.nasDeviceId && boundMac &&
    sub.account.status === "ACTIVE" && sub.account.customer.status === "ACTIVE" &&
    portalUser && portalUser.status === "ACTIVE" && portalUser.contactVerified &&
    portalUser.email.toLowerCase() === email && sub.account.customer.verifiedEmail
  );
  if (!eligible || !sub || !portalUser) return HOTSPOT_RECOVERY_GENERIC;
  const serviceSubscriptions = await db.subscription.findMany({ where: { serviceId: sub.serviceId } });
  const activeEntitlement = selectActiveEntitlement(serviceSubscriptions).sub;
  if (!activeEntitlement || activeEntitlement.id !== sub.id ||
      (activeEntitlement.dataAllowanceMb !== null && remainingMb(activeEntitlement, now) <= 0)) {
    return HOTSPOT_RECOVERY_GENERIC;
  }

  const code = newHotspotRecoveryCode();
  const digest = digestHotspotRecoveryCode(code, pepper());
  if (!digest) throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  const expiresAt = new Date(now.getTime() + HOTSPOT_RECOVERY_TTL_MS);
  const cHash = contactDigest(email);

  let challengeRow;
  try {
    challengeRow = await db.$transaction(async (tx) => {
      const current = await tx.hotspotRecoveryChallenge.findUnique({ where: { subscriptionId: sub.id } });
      const resendCooldownMs = process.env.NODE_ENV === "test" ? 0 : 60_000;
      if (current && current.consumedAt === null && current.expiresAt > now &&
          current.attempts < HOTSPOT_RECOVERY_MAX_ATTEMPTS) {
        // Do not let unauthenticated callers replace an active code and
        // invalidate a code that has already been delivered to the customer.
        return null;
      }
      // An exhausted challenge is no longer usable. Permit the verified
      // account holder to request a fresh code immediately rather than making
      // the five-attempt lockout last for the resend cooldown as well.
      // For consumed or expired challenges, retain the database-backed
      // cooldown so callers cannot churn delivered codes across app replicas.
      if (current && current.attempts < HOTSPOT_RECOVERY_MAX_ATTEMPTS &&
          !recoveryResendCooldownOpen(current, now, resendCooldownMs)) {
        return null;
      }
      const data = {
        portalUserId: portalUser.id,
        accountId: sub.customerAccountId,
        serviceId: sub.serviceId,
        deviceMac: boundMac!,
        contactHash: cHash,
        channel: "EMAIL",
        codeDigest: digest,
        expiresAt,
        attempts: 0,
        consumedAt: null,
        createdAt: now,
        requesterIpHash: ipDigest(input.ip),
      };
      if (current) {
        const replaced = await tx.hotspotRecoveryChallenge.updateMany({
          where: {
            id: current.id,
            OR: [
              { consumedAt: { not: null } },
              { expiresAt: { lte: now } },
              { attempts: { gte: HOTSPOT_RECOVERY_MAX_ATTEMPTS } },
            ],
          },
          data,
        });
        if (replaced.count !== 1) return null;
        return tx.hotspotRecoveryChallenge.findUnique({ where: { id: current.id } });
      }
      return tx.hotspotRecoveryChallenge.create({ data: { ...data, subscriptionId: sub.id } });
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return HOTSPOT_RECOVERY_GENERIC;
    throw error;
  }
  if (!challengeRow) return HOTSPOT_RECOVERY_GENERIC;

  // Consume the email quota only when this request actually created/replaced
  // a challenge eligible for delivery. Requests blocked by an existing active
  // challenge must not burn the recipient's quota.
  try {
    await enforceRateLimitStrict(`hotspot-recovery-request:email:${createHash("sha256").update(email).digest("hex")}`, 3, 60 * 60_000);
  } catch (error) {
    await db.hotspotRecoveryChallenge.updateMany({
      where: { id: challengeRow.id, codeDigest: digest, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if ((error as { code?: string }).code === "RATE_LIMITED") return HOTSPOT_RECOVERY_GENERIC;
    throw error;
  }

  const delivery = await dispatchOtp({
    purpose: "HOTSPOT_RECOVERY",
    email,
    phone: sub.account.customer.verifiedPhone ? sub.account.customer.phone : null,
    code,
    ttlMinutes: HOTSPOT_RECOVERY_TTL_MS / 60_000,
    customerAccountId: sub.customerAccountId,
  });
  const echo = process.env.NODE_ENV !== "production" && process.env.HFX_EXPOSE_OTP_IN_RESPONSE === "1";
  if (!delivery.some((item) => item.sent) && !echo) {
    // Do not leave an undelivered production challenge usable. Development
    // echo is explicitly gated and exists only for local integration tests.
    await db.hotspotRecoveryChallenge.updateMany({
      where: { id: challengeRow.id, codeDigest: digest, consumedAt: null },
      data: { consumedAt: new Date() },
    });
  }
  return echo
    ? { ...HOTSPOT_RECOVERY_GENERIC, devVerificationCode: code }
    : HOTSPOT_RECOVERY_GENERIC;
}

/**
 * Consume a one-time OTP and rotate the device credential in one transaction.
 * A successful recovery revokes every prior credential for this subscription.
 */
export async function completeHotspotRecovery(input: {
  subscriptionReference: string;
  email: string;
  code: string;
  mac: string;
  nas: string;
  ip: string;
}): Promise<{ cookieValue: string; cookieName: string; cookieOptions: typeof HOTSPOT_RECONNECT_COOKIE_OPTIONS; username: string; disconnectPending: number; disconnectedSessions: number }> {
  const email = input.email.trim().toLowerCase();
  const mac = normalizeMac(input.mac);
  if (!mac || !/^\d{6}$/.test(input.code) || !/^HFX-SUB-[A-Z0-9-]{3,32}$/i.test(input.subscriptionReference)) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const sub = await db.subscription.findUnique({
    where: { reference: input.subscriptionReference.toUpperCase() },
    include: {
      account: { include: { customer: true, portalUser: true } },
      service: { include: { nasDevice: true } },
    },
  });
  const portalUser = sub?.account.portalUser;
  const now = new Date();
  if (!sub || sub.source !== "VOUCHER" || !sub.voucherId || sub.status !== "ACTIVE" ||
      (sub.expiryTime && sub.expiryTime <= now) || sub.service.type !== "HOTSPOT" ||
      sub.service.status !== "ACTIVE" || sub.account.status !== "ACTIVE" ||
      sub.account.customer.status !== "ACTIVE" || !portalUser || portalUser.status !== "ACTIVE" ||
      !portalUser.contactVerified || !sub.account.customer.verifiedEmail ||
      portalUser.email.toLowerCase() !== email || normalizeMac(sub.service.networkIdentity) !== mac) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const serviceSubscriptions = await db.subscription.findMany({ where: { serviceId: sub.serviceId } });
  const activeEntitlement = selectActiveEntitlement(serviceSubscriptions).sub;
  if (!activeEntitlement || activeEntitlement.id !== sub.id ||
      (activeEntitlement.dataAllowanceMb !== null && remainingMb(activeEntitlement, now) <= 0)) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const nas = await db.nASDevice.findFirst({
    where: { code: input.nas.trim().slice(0, 60), status: "ONLINE" },
    select: { id: true, code: true, vendor: true, status: true, hotspotAddress: true },
  });
  if (!nas || !recoveryNasEligible(nas) || !sub.service.nasDeviceId || sub.service.nasDeviceId !== nas.id) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const cHash = contactDigest(email);
  const challenge = await db.hotspotRecoveryChallenge.findUnique({
    where: { subscriptionId: sub.id },
  });
  if (!challenge || challenge.portalUserId !== portalUser.id || challenge.accountId !== sub.customerAccountId ||
      challenge.serviceId !== sub.serviceId || challenge.deviceMac !== mac || challenge.contactHash !== cHash ||
      challenge.consumedAt !== null || challenge.expiresAt <= now || challenge.attempts >= HOTSPOT_RECOVERY_MAX_ATTEMPTS) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }
  const challengeRow = challenge;

  const matches = recoveryCodeMatches(input.code, challengeRow.codeDigest, pepper());
  if (!matches) {
    if (recoveryFailureConsumesAttempt(challengeRow.requesterIpHash, input.ip)) {
      await db.hotspotRecoveryChallenge.updateMany({
        where: { id: challengeRow.id, consumedAt: null, attempts: { lt: HOTSPOT_RECOVERY_MAX_ATTEMPTS } },
        data: { attempts: { increment: 1 } },
      });
    }
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  let previousCredentials: { id: string; username: string }[] = [];
  const issued = issueReconnectCredential(now.getTime());
  let ciphertext: string;
  try {
    ciphertext = encryptReconnectSecret(issued.secret, { username: issued.username, subscriptionId: sub.id });
  } catch {
    throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  }
  const cookieValue = `${issued.username}.${issued.secret}`;

  const consumedAt = new Date();
  await db.$transaction(async (tx) => {
    const consumed = await tx.hotspotRecoveryChallenge.updateMany({
      where: {
        id: challengeRow.id,
        consumedAt: null,
        expiresAt: { gt: consumedAt },
        codeDigest: challengeRow.codeDigest,
        attempts: { lt: HOTSPOT_RECOVERY_MAX_ATTEMPTS },
      },
      data: { consumedAt },
    });
    if (consumed.count !== 1) throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);

    previousCredentials = await tx.hotspotReconnectCredential.findMany({
      where: { subscriptionId: sub.id },
      select: { id: true, username: true },
      orderBy: { createdAt: "desc" },
    });
    await tx.hotspotReconnectCredential.updateMany({
      where: { subscriptionId: sub.id, revokedAt: null },
      data: { revokedAt: now, revocationReason: "RECOVERY_ROTATION" },
    });
    await tx.hotspotReconnectCredential.create({
      data: {
        username: issued.username,
        secretDigest: issued.digest,
        secretCiphertext: ciphertext,
        subscriptionId: sub.id,
        serviceId: sub.serviceId,
        deviceMac: mac,
        nasDeviceId: nas.id,
        expiresAt: issued.expiresAt,
        rotatedFromId: previousCredentials[0]?.id ?? null,
      },
    });
    await tx.auditLog.create({
      data: {
        actorType: "CUSTOMER",
        actorId: null,
        actorName: email,
        action: "HOTSPOT_CREDENTIAL_RECOVERED",
        entityType: "Subscription",
        entityId: sub.id,
        afterJson: JSON.stringify({ deviceMac: mac, nas: nas.code, revokedPriorCredentials: true }),
        source: "captive_portal_recovery",
      },
    });
  });

  let enforcement = { disconnected: 0, pending: 0 };
  try {
    enforcement = await disconnectHotspotCredentialSessions(previousCredentials.map((row) => row.username));
  } catch {
    // The new credential is already committed and usable. Do not lose the
    // newly issued cookie because an old-session CoA/logging adapter failed.
    enforcement.pending = previousCredentials.length;
  }
  return {
    disconnectPending: enforcement.pending,
    disconnectedSessions: enforcement.disconnected,
    cookieValue,
    cookieName: HOTSPOT_RECONNECT_COOKIE,
    cookieOptions: HOTSPOT_RECONNECT_COOKIE_OPTIONS,
    username: issued.username,
  };
}
