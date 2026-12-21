-- Extend the canonical challenge created by 20261219000000_hotspot_recovery_credentials.
-- The old migration attempted to create a second challenge table and a weaker
-- HotspotDeviceCredential model. Keep one challenge model and one credential
-- architecture (HotspotReconnectCredential).
ALTER TABLE "HotspotRecoveryChallenge"
  ADD COLUMN "portalUserId" TEXT,
  ADD COLUMN "serviceId" TEXT,
  ADD COLUMN "deviceMac" TEXT;

-- Backfill the challenge context from the referenced subscription. Recovery
-- challenges are ephemeral; discard any orphaned rows that cannot be safely
-- associated with a verified portal identity and service.
UPDATE "HotspotRecoveryChallenge" AS challenge
SET
  "portalUserId" = portal."id",
  "serviceId" = service."id",
  "deviceMac" = service."networkIdentity"
FROM "Subscription" AS subscription
JOIN "Service" AS service ON service."id" = subscription."serviceId"
JOIN "CustomerPortalUser" AS portal ON portal."customerAccountId" = subscription."customerAccountId"
WHERE challenge."subscriptionId" = subscription."id";

DELETE FROM "HotspotRecoveryChallenge"
WHERE "portalUserId" IS NULL OR "serviceId" IS NULL OR "deviceMac" IS NULL;

ALTER TABLE "HotspotRecoveryChallenge"
  ALTER COLUMN "portalUserId" SET NOT NULL,
  ALTER COLUMN "serviceId" SET NOT NULL,
  ALTER COLUMN "deviceMac" SET NOT NULL;

ALTER TABLE "HotspotRecoveryChallenge"
  ADD CONSTRAINT "HotspotRecoveryChallenge_portalUserId_fkey"
  FOREIGN KEY ("portalUserId") REFERENCES "CustomerPortalUser"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "HotspotRecoveryChallenge"
  ADD CONSTRAINT "HotspotRecoveryChallenge_serviceId_fkey"
  FOREIGN KEY ("serviceId") REFERENCES "Service"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "HotspotRecoveryChallenge_portalUserId_serviceId_createdAt_idx"
  ON "HotspotRecoveryChallenge"("portalUserId", "serviceId", "createdAt");
