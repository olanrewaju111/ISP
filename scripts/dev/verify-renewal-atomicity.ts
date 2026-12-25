import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { renewSubscription } from "@/lib/subscription";

const TS = Date.now().toString();
const report = (name: string, ok: boolean, detail: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) process.exitCode = 1;
};
const hashKey = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);

async function main() {
  const account = await db.customerAccount.findFirst({ include: { wallet: true } });
  if (!account?.wallet) throw new Error("Renewal test requires a seeded customer account with a wallet");
  const walletId = account.wallet.id;
  const walletBefore = account.wallet.balance;
  await db.wallet.update({ where: { id: walletId }, data: { balance: walletBefore + 500_000 } });

  const service = await db.service.create({
    data: {
      code: `REN-ATOMIC-SVC-${TS}`,
      name: "Renewal atomicity verification service",
      type: "PPPOE",
      status: "ACTIVE",
      customerAccountId: account.id,
      locationText: "CI renewal verification",
      networkIdentity: `ren-atomic-${TS}`,
    },
  });
  const product = await db.product.create({
    data: {
      code: `REN-ATOMIC-PRD-${TS}`,
      name: "Renewal atomicity verification plan",
      category: "FIXED_DATA",
      status: "ACTIVE",
      retailPrice: 50_000,
      wholesalePrice: null,
      dataAllowanceMb: 1024,
      downloadKbps: 10240,
      uploadKbps: 5120,
      validityDays: 30,
      rolloverEnabled: true,
    },
  });
  const oldExpiry = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const subscription = await db.subscription.create({
    data: {
      reference: `SUB-REN-ATOMIC-${TS}`,
      customerAccountId: account.id,
      serviceId: service.id,
      productId: product.id,
      status: "EXPIRED",
      source: "WALLET",
      activationTime: new Date(oldExpiry.getTime() - 30 * 864e5),
      expiryTime: oldExpiry,
      priceAtPurchase: 50_000,
      dataAllowanceMb: 1024,
      dataUsedMb: 100,
      downloadUsedMb: 100,
      uploadUsedMb: 0,
      rolloverMb: 0,
      rolloverUsedMb: 0,
      autoRenew: false,
    },
  });

  const rollbackKey = `renew-rollback-${TS}`;
  const rollbackHash = hashKey(rollbackKey);
  const rollbackCorrelation = `renew-request-${rollbackHash}`;
  const rollbackReference = `REN-${subscription.reference}-REQ-${rollbackHash}`;
  const beforeRollback = await db.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  const balanceBeforeRollback = (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;
  let injectedFailureObserved = false;
  try {
    await db.$executeRawUnsafe(
      `CREATE TRIGGER "fail_renewal_success" BEFORE INSERT ON "SubscriptionEvent" WHEN NEW."event" = 'RENEWAL_SUCCESS' BEGIN SELECT RAISE(ABORT, 'injected renewal event failure'); END;`,
    );
    try {
      await renewSubscription(subscription.id, null, { skipEligibility: true, idempotencyKey: rollbackKey, expectedExpiryTime: oldExpiry });
    } catch {
      injectedFailureObserved = true;
    }
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "fail_renewal_success";`).catch(() => {});
  }
  const afterRollback = await db.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  const balanceAfterRollback = (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;
  const rollbackLedger = await db.walletLedger.findUnique({ where: { reference: rollbackReference } });
  const rollbackEvents = await db.subscriptionEvent.count({
    where: { subscriptionId: subscription.id, correlationId: rollbackCorrelation, event: "RENEWAL_SUCCESS" },
  });
  report(
    "RENEW-ROLLBACK",
    injectedFailureObserved &&
      balanceAfterRollback === balanceBeforeRollback &&
      afterRollback.expiryTime?.getTime() === beforeRollback.expiryTime?.getTime() &&
      afterRollback.rolloverMb === beforeRollback.rolloverMb &&
      afterRollback.rolloverBankedCycleExpiry?.getTime() === beforeRollback.rolloverBankedCycleExpiry?.getTime() &&
      !rollbackLedger && rollbackEvents === 0,
    `injected lifecycle-event failure observed=${injectedFailureObserved}; wallet ${balanceBeforeRollback}->${balanceAfterRollback}; expiry unchanged=${afterRollback.expiryTime?.getTime() === beforeRollback.expiryTime?.getTime()}; rollover unchanged=${afterRollback.rolloverMb === beforeRollback.rolloverMb}; ledger=${!!rollbackLedger}; success events=${rollbackEvents}`,
  );

  const successKey = `renew-success-${TS}`;
  const successHash = hashKey(successKey);
  const successCorrelation = `renew-request-${successHash}`;
  const successReference = `REN-${subscription.reference}-REQ-${successHash}`;
  const balanceBeforeSuccess = (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;
  const [first, second] = await Promise.allSettled([
    renewSubscription(subscription.id, null, { skipEligibility: true, idempotencyKey: successKey, expectedExpiryTime: oldExpiry }),
    renewSubscription(subscription.id, null, { skipEligibility: true, idempotencyKey: successKey }),
  ]);
  const afterConcurrent = await db.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  const balanceAfterSuccess = (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;
  const debitRows = await db.walletLedger.count({ where: { reference: successReference, type: "RENEWAL", direction: "DEBIT" } });
  const successEvents = await db.subscriptionEvent.count({
    where: { subscriptionId: subscription.id, event: "RENEWAL_SUCCESS", correlationId: successCorrelation },
  });
  const rolloverEvents = await db.subscriptionEvent.count({
    where: { subscriptionId: subscription.id, event: "ROLLOVER_BANKED", correlationId: successCorrelation },
  });
  const bothSucceeded = [first, second].every((r) => r.status === "fulfilled" && r.value.renewed);
  report(
    "RENEW-CONCURRENCY",
    bothSucceeded && debitRows === 1 && successEvents === 1 &&
      balanceBeforeSuccess - balanceAfterSuccess === 50_000 &&
      afterConcurrent.status === "ACTIVE" &&
      !!afterConcurrent.expiryTime && afterConcurrent.expiryTime > oldExpiry &&
      afterConcurrent.rolloverMb > 0 && rolloverEvents === 1,
    `fulfilled=${[first.status, second.status].join("/")}; debit rows=${debitRows}; success events=${successEvents}; rollover events=${rolloverEvents}; wallet delta=${balanceBeforeSuccess - balanceAfterSuccess}; rollover pool=${afterConcurrent.rolloverMb}MB`,
  );

  const expiryAfterConcurrent = afterConcurrent.expiryTime?.getTime();
  const balanceBeforeReplay = balanceAfterSuccess;
  const stalePageRetry = await renewSubscription(subscription.id, null, {
    skipEligibility: true,
    idempotencyKey: `renew-stale-page-${TS}`,
    expectedExpiryTime: oldExpiry,
  });
  const afterStaleRetry = await db.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  const balanceAfterStaleRetry = (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;
  report(
    "RENEW-STALE-PAGE",
    stalePageRetry.renewed && stalePageRetry.reason === "ALREADY_RENEWED" &&
      afterStaleRetry.expiryTime?.getTime() === expiryAfterConcurrent &&
      balanceAfterStaleRetry === balanceBeforeReplay,
    `stale request reason=${stalePageRetry.reason ?? "none"}; expiry unchanged=${afterStaleRetry.expiryTime?.getTime() === expiryAfterConcurrent}; wallet unchanged=${balanceAfterStaleRetry === balanceBeforeReplay}`,
  );

  const replay = await renewSubscription(subscription.id, null, {
    skipEligibility: true, idempotencyKey: successKey, expectedExpiryTime: oldExpiry,
  });
  const afterReplay = await db.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  const balanceAfterReplay = (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;
  report(
    "RENEW-REPLAY",
    replay.renewed && replay.reason === "ALREADY_RENEWED" &&
      afterReplay.expiryTime?.getTime() === expiryAfterConcurrent &&
      balanceAfterReplay === balanceBeforeReplay &&
      await db.walletLedger.count({ where: { reference: successReference } }) === 1,
    `retry reason=${replay.reason ?? "none"}; expiry unchanged=${afterReplay.expiryTime?.getTime() === expiryAfterConcurrent}; wallet unchanged=${balanceAfterReplay === balanceBeforeReplay}`,
  );

  // Restore the shared seeded wallet and remove all test artifacts.
  await db.wallet.update({ where: { id: walletId }, data: { balance: walletBefore } });
  await db.walletLedger.deleteMany({ where: { walletId, reference: { startsWith: `REN-${subscription.reference}-REQ-` } } });
  await db.notification.deleteMany({ where: { relatedId: subscription.id } });
  await db.auditLog.deleteMany({ where: { correlationId: { in: [rollbackCorrelation, successCorrelation] } } });
  await db.subscriptionEvent.deleteMany({ where: { subscriptionId: subscription.id } });
  await db.subscription.delete({ where: { id: subscription.id } });
  await db.service.delete({ where: { id: service.id } });
  await db.product.delete({ where: { id: product.id } });
}

main()
  .catch((error) => {
    console.error("RENEWAL ATOMICITY SUITE ERROR:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
