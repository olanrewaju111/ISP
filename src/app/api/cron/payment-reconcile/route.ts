import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { getAdapter } from "@/lib/payments";
import { settlePayment } from "@/lib/payments/settle";
import { audit, newCorrelationId } from "@/lib/audit";
import { logEvent } from "@/lib/observability";
import { paymentReconciliationDisposition } from "@/lib/payment-reconciliation";

const LEASE_MS = 90_000;
const COOLDOWN_MS = 5 * 60_000;
const INITIATED_STALE_MS = 2 * 60_000;
const PENDING_STALE_MS = 10 * 60_000;

function authorized(req: NextRequest): boolean {
  const expected = (process.env.PAYMENT_RECONCILE_CRON_SECRET || process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET || "").trim();
  const received = req.headers.get("authorization") ?? "";
  if (expected.length < 32 || !received.startsWith("Bearer ")) return false;
  const a = Buffer.from(received.slice(7));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

type LeaseValue = { token: string; leaseUntil: number; nextAttemptAt: number };

function parseLease(value: string): LeaseValue | null {
  try {
    const parsed = JSON.parse(value) as Partial<LeaseValue>;
    if (
      typeof parsed.token !== "string" ||
      typeof parsed.leaseUntil !== "number" ||
      typeof parsed.nextAttemptAt !== "number"
    ) return null;
    return parsed as LeaseValue;
  } catch {
    return null;
  }
}

/**
 * SystemSetting's unique key/value pair is used as a small CAS lease so this
 * cron can run on multiple app replicas without adding a payment state that
 * could race a provider callback. A crashed worker releases itself by expiry.
 */
async function claimPaymentLease(paymentId: string): Promise<{ key: string; value: string } | null> {
  const key = `payment-reconcile-lease:${paymentId}`;
  const now = Date.now();
  const token = randomUUID();
  const value = JSON.stringify({ token, leaseUntil: now + LEASE_MS, nextAttemptAt: 0 });
  const existing = await db.systemSetting.findUnique({ where: { key } });
  if (!existing) {
    try {
      await db.systemSetting.create({ data: { key, value, category: "INTERNAL", label: "Internal payment reconciliation lease/cooldown" } });
      return { key, value };
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
    }
  }
  const current = await db.systemSetting.findUnique({ where: { key } });
  if (!current) return null;
  const parsed = parseLease(current.value);
  if (parsed && (parsed.leaseUntil > now || parsed.nextAttemptAt > now)) return null;
  const changed = await db.systemSetting.updateMany({
    where: { key, value: current.value },
    data: { value },
  });
  return changed.count === 1 ? { key, value } : null;
}

async function finishPaymentLease(lease: { key: string; value: string }, terminal: boolean): Promise<void> {
  if (terminal) {
    await db.systemSetting.deleteMany({ where: { key: lease.key, value: lease.value } });
    return;
  }
  const cooldown = JSON.stringify({
    token: "",
    leaseUntil: 0,
    nextAttemptAt: Date.now() + COOLDOWN_MS,
  });
  await db.systemSetting.updateMany({
    where: { key: lease.key, value: lease.value },
    data: { value: cooldown },
  });
}

function safeLog(level: "info" | "warn" | "error", event: string, data: Record<string, unknown> = {}): void {
  try { logEvent(level, "provider", event, data); } catch { /* observability must not affect reconciliation */ }
}

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * Reconcile provider states for stale real-provider payments.
 * This endpoint never creates a second checkout and never trusts browser
 * redirects. It only settles from a provider's server-to-server verification.
 */
export async function POST(req: NextRequest) {
  if (!(process.env.PAYMENT_RECONCILE_CRON_SECRET ?? process.env.HOTSPOT_ENFORCEMENT_CRON_SECRET ?? "").trim()) {
    return json(503, { ok: false, error: "Payment reconciliation is not configured" });
  }
  if (!authorized(req)) return json(401, { ok: false, error: "Unauthorized" });

  const url = new URL(req.url);
  const requestedLimit = Number(url.searchParams.get("limit") ?? "25");
  const limit = Number.isInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 25;
  const now = Date.now();
  const initiatedBefore = new Date(now - INITIATED_STALE_MS);
  const pendingBefore = new Date(now - PENDING_STALE_MS);
  const correlationId = newCorrelationId("payment-reconcile");

  safeLog("info", "payment.reconciliation.started", { correlationId, limit });
  const loadPayments = () => db.payment.findMany({
    where: {
      provider: { in: ["FLUTTERWAVE", "OPAY"] },
      OR: [
        { status: "INITIATED", createdAt: { lt: initiatedBefore } },
        { status: "PENDING", updatedAt: { lt: pendingBefore } },
        // Recover legacy rows that the previous implementation marked FAILED
        // for ambiguous transport/malformed provider initiation outcomes.
        { status: "FAILED", failureReason: { in: [
          "Payment provider initiation failed (PROVIDER_ERROR)",
          "Payment provider initiation failed (PROVIDER_MALFORMED)",
          "Payment provider initiation failed (PROVIDER_REJECTED)",
        ] }, updatedAt: { lt: pendingBefore } },
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
    select: {
      id: true,
      reference: true,
      provider: true,
      providerRef: true,
      amount: true,
      currency: true,
      status: true,
      purpose: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  let payments: Awaited<ReturnType<typeof loadPayments>>;
  try {
    payments = await loadPayments();
  } catch (error) {
    safeLog("error", "payment.reconciliation.query_failed", {
      correlationId,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return json(500, { ok: false, correlationId, error: "Payment reconciliation could not load candidates" });
  }

  const counts = { examined: payments.length, claimed: 0, settled: 0, failed: 0, pending: 0, mismatched: 0, skipped: 0, errors: 0 };

  for (const payment of payments) {
    let lease: { key: string; value: string } | null = null;
    let terminal = false;
    try {
      lease = await claimPaymentLease(payment.id);
      if (!lease) {
        counts.skipped++;
        continue;
      }
      counts.claimed++;
      const adapter = getAdapter(payment.provider);
      if (!adapter.isConfigured()) {
        counts.skipped++;
        continue;
      }

      const verification = await adapter.verifyTransaction(payment.reference, { correlationId, operation: "verification" });
      const disposition = paymentReconciliationDisposition(payment.provider, verification.status);

      if (disposition === "SETTLE_SUCCESS") {
        const providerReferenceMismatch = payment.provider === "OPAY" &&
          (!payment.providerRef || verification.providerRef !== payment.providerRef);
        if (
          !verification.verified ||
          !Number.isSafeInteger(verification.amount) ||
          verification.amount === undefined ||
          verification.amount <= 0 ||
          verification.currency !== "NGN" ||
          payment.currency !== "NGN" ||
          typeof verification.providerRef !== "string" ||
          !verification.providerRef.trim() ||
          providerReferenceMismatch
        ) {
          counts.mismatched++;
          await audit({
            actor: null,
            action: "PAYMENT_RECONCILIATION_FAILED",
            entityType: "Payment",
            entityId: payment.id,
            after: {
              reason: providerReferenceMismatch ? "PROVIDER_REFERENCE_MISMATCH" : "PROVIDER_SUCCESS_WITH_INCOMPLETE_VERIFICATION",
              provider: payment.provider,
              status: verification.status,
            },
            source: "PAYMENT_RECONCILIATION_CRON",
            correlationId,
          });
          continue;
        }
        try {
          await settlePayment({
            reference: payment.reference,
            outcome: "SUCCESSFUL",
            source: payment.provider === "OPAY" ? "OPAY_WEBHOOK" : "FLW_WEBHOOK",
            providerRef: verification.providerRef,
            capturedAmount: verification.amount,
            correlationId,
            allowRescue: true,
          });
          counts.settled++;
          terminal = true;
        } catch (error) {
          counts.mismatched++;
          await audit({
            actor: null,
            action: "PAYMENT_RECONCILIATION_FAILED",
            entityType: "Payment",
            entityId: payment.id,
            before: { status: payment.status, amount: payment.amount, currency: payment.currency },
            after: { reason: (error as { code?: string }).code === "SETTLEMENT_AMOUNT_MISMATCH" ? "CAPTURED_AMOUNT_MISMATCH" : "SETTLEMENT_REJECTED", provider: payment.provider },
            source: "PAYMENT_RECONCILIATION_CRON",
            correlationId,
          });
        }
      } else if (disposition === "SETTLE_FAILURE") {
        const changed = await db.payment.updateMany({
          where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] } },
          data: {
            status: "FAILED",
            failureReason: "Provider server-to-server reconciliation reported a terminal failure",
            providerRef: verification.providerRef ?? payment.providerRef,
          },
        });
        if (changed.count === 1) {
          await audit({
            actor: null,
            action: "PAYMENT_RECONCILED_FAILED",
            entityType: "Payment",
            entityId: payment.id,
            before: { status: payment.status },
            after: { status: "FAILED", provider: payment.provider, providerStatus: verification.status },
            source: "PAYMENT_RECONCILIATION_CRON",
            correlationId,
          });
          counts.failed++;
          terminal = true;
        } else {
          counts.skipped++;
        }
      } else if (disposition === "MARK_PENDING") {
        const changed = await db.payment.updateMany({
          where: { id: payment.id, status: "INITIATED" },
          data: { status: "PENDING" },
        });
        if (changed.count === 1) counts.pending++;
        else counts.skipped++;
      } else {
        // NOT_FOUND, provider errors and unknown statuses are intentionally
        // left unchanged. A transient provider response must never expire or
        // fail a payment that might still be captured.
        counts.skipped++;
      }
    } catch (error) {
      counts.errors++;
      safeLog("error", "payment.reconciliation.item_failed", {
        correlationId,
        paymentId: payment.id,
        provider: payment.provider,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    } finally {
      if (lease) {
        try { await finishPaymentLease(lease, terminal); } catch {
          safeLog("warn", "payment.reconciliation.lease_release_failed", {
            correlationId,
            paymentId: payment.id,
          });
        }
      }
    }
  }

  safeLog("info", "payment.reconciliation.completed", { correlationId, ...counts });
  return json(200, { ok: true, correlationId, ...counts });
}
