CREATE TABLE "HotspotDisconnectJob" (
  "id" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "subscriptionId" TEXT,
  "nasDeviceId" TEXT,
  "username" TEXT NOT NULL,
  "acctSessionId" TEXT,
  "deviceMac" TEXT,
  "sourceReference" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 8,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastAttemptAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "HotspotDisconnectJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "HotspotDisconnectJob_status_check"
    CHECK ("status" IN ('PENDING','RETRYING','PROCESSING','CONFIRMED','ESCALATED')),
  CONSTRAINT "HotspotDisconnectJob_attempts_check"
    CHECK ("attempts" >= 0 AND "maxAttempts" > 0 AND "attempts" <= "maxAttempts")
);
CREATE UNIQUE INDEX "HotspotDisconnectJob_idempotencyKey_key" ON "HotspotDisconnectJob"("idempotencyKey");
CREATE INDEX "HotspotDisconnectJob_status_nextAttemptAt_idx" ON "HotspotDisconnectJob"("status","nextAttemptAt");
CREATE INDEX "HotspotDisconnectJob_subscriptionId_status_idx" ON "HotspotDisconnectJob"("subscriptionId","status");
CREATE INDEX "HotspotDisconnectJob_sourceReference_idx" ON "HotspotDisconnectJob"("sourceReference");
