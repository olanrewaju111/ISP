-- myWorldConnect hotspot credential recovery (PostgreSQL production schema).
-- Raw reconnect secrets are AEAD-encrypted for RADIUS CHAP verification and
-- separately SHA-256 digested for constant-time PAP verification. OTPs are
-- HMAC-digested with HFX_HOTSPOT_RECOVERY_PEPPER.
CREATE TABLE "HotspotReconnectCredential" (
    "id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "secretDigest" TEXT NOT NULL,
    "secretCiphertext" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "deviceMac" TEXT NOT NULL,
    "nasDeviceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revocationReason" TEXT,
    "rotatedFromId" TEXT,
    CONSTRAINT "HotspotReconnectCredential_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "HotspotReconnectCredential_username_key"
ON "HotspotReconnectCredential"("username");
CREATE INDEX "HotspotReconnectCredential_subscriptionId_idx"
ON "HotspotReconnectCredential"("subscriptionId");
CREATE INDEX "HotspotReconnectCredential_serviceId_idx"
ON "HotspotReconnectCredential"("serviceId");
CREATE INDEX "HotspotReconnectCredential_expiresAt_revokedAt_idx"
ON "HotspotReconnectCredential"("expiresAt", "revokedAt");

CREATE TABLE "HotspotRecoveryChallenge" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "contactHash" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "codeDigest" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requesterIpHash" TEXT,
    CONSTRAINT "HotspotRecoveryChallenge_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HotspotRecoveryChallenge_accountId_createdAt_idx"
ON "HotspotRecoveryChallenge"("accountId", "createdAt");
CREATE UNIQUE INDEX "HotspotRecoveryChallenge_subscriptionId_key"
ON "HotspotRecoveryChallenge"("subscriptionId");
CREATE INDEX "HotspotRecoveryChallenge_expiresAt_consumedAt_idx"
ON "HotspotRecoveryChallenge"("expiresAt", "consumedAt");
