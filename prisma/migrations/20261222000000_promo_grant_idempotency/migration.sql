-- Durable idempotency for walk-in promotional grants.
ALTER TABLE "PromotionalEntitlement" ADD COLUMN "grantKey" TEXT;
CREATE UNIQUE INDEX "PromotionalEntitlement_grantKey_key"
ON "PromotionalEntitlement"("grantKey");
