-- Support-authorized hotspot device rebinding.
-- Additive only: preserve all existing RADIUS sessions and subscriber records.

ALTER TABLE "RadiusSession"
  ADD COLUMN "callingStationId" TEXT;

CREATE TABLE "HotspotDeviceRebindClaim" (
  "id" TEXT NOT NULL,
  "codeDigest" TEXT NOT NULL,
  "subscriptionId" TEXT NOT NULL,
  "serviceId" TEXT NOT NULL,
  "deviceMac" TEXT NOT NULL,
  "nasDeviceId" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "evidenceReference" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "HotspotDeviceRebindClaim_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "HotspotDeviceRebindClaim_codeDigest_key"
  ON "HotspotDeviceRebindClaim"("codeDigest");

CREATE INDEX "HotspotDeviceRebindClaim_subscriptionId_createdAt_idx"
  ON "HotspotDeviceRebindClaim"("subscriptionId", "createdAt");

CREATE INDEX "HotspotDeviceRebindClaim_expiresAt_consumedAt_idx"
  ON "HotspotDeviceRebindClaim"("expiresAt", "consumedAt");
