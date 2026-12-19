CREATE TABLE "HotspotRecoveryChallenge" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "portalUserId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "deviceMac" TEXT NOT NULL,
    "codeDigest" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "HotspotRecoveryChallenge_portalUserId_serviceId_createdAt_idx"
ON "HotspotRecoveryChallenge"("portalUserId", "serviceId", "createdAt");
CREATE INDEX "HotspotRecoveryChallenge_expiresAt_idx"
ON "HotspotRecoveryChallenge"("expiresAt");

CREATE TABLE "HotspotDeviceCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "deviceMac" TEXT NOT NULL,
    "encryptedPassword" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "HotspotDeviceCredential_username_key"
ON "HotspotDeviceCredential"("username");
CREATE INDEX "HotspotDeviceCredential_serviceId_deviceMac_revokedAt_idx"
ON "HotspotDeviceCredential"("serviceId", "deviceMac", "revokedAt");

ALTER TABLE "HotspotRecoveryChallenge"
  ADD CONSTRAINT "HotspotRecoveryChallenge_portalUserId_fkey"
  FOREIGN KEY ("portalUserId") REFERENCES "CustomerPortalUser"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "HotspotRecoveryChallenge"
  ADD CONSTRAINT "HotspotRecoveryChallenge_serviceId_fkey"
  FOREIGN KEY ("serviceId") REFERENCES "Service"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "HotspotDeviceCredential"
  ADD CONSTRAINT "HotspotDeviceCredential_serviceId_fkey"
  FOREIGN KEY ("serviceId") REFERENCES "Service"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "HotspotRecoveryChallenge_createdAt_idx"
  ON "HotspotRecoveryChallenge"("createdAt");
