-- Restore schema objects missing from the production PostgreSQL database.
-- All operations are additive.

ALTER TABLE "Product"
ADD COLUMN "appScopeJson" TEXT;

ALTER TABLE "Promotion"
ADD COLUMN "channelsJson" TEXT NOT NULL DEFAULT '[]',
ADD COLUMN "discountType" TEXT,
ADD COLUMN "discountValue" INTEGER,
ADD COLUMN "maxPerDevice" INTEGER;

CREATE TABLE "PromoRedemption" (
    "id" TEXT NOT NULL,
    "promotionId" TEXT NOT NULL,
    "paymentId" TEXT,
    "customerAccountId" TEXT NOT NULL,
    "deviceIdentity" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'WALKIN',
    "discountKobo" INTEGER NOT NULL DEFAULT 0,
    "bonusDataMb" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'RESERVED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PromoRedemption_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PromoRedemption_promotionId_idx"
ON "PromoRedemption"("promotionId");

CREATE INDEX "PromoRedemption_deviceIdentity_idx"
ON "PromoRedemption"("deviceIdentity");

CREATE INDEX "PromoRedemption_status_idx"
ON "PromoRedemption"("status");

CREATE UNIQUE INDEX "PromoRedemption_promotionId_paymentId_key"
ON "PromoRedemption"("promotionId", "paymentId");

CREATE INDEX "RadiusSession_serviceId_idx"
ON "RadiusSession"("serviceId");

ALTER TABLE "PromoRedemption"
ADD CONSTRAINT "PromoRedemption_promotionId_fkey"
FOREIGN KEY ("promotionId") REFERENCES "Promotion"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PromoRedemption"
ADD CONSTRAINT "PromoRedemption_paymentId_fkey"
FOREIGN KEY ("paymentId") REFERENCES "Payment"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
