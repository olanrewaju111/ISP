-- Correlate RADIUS accounting packets and NAS enforcement attempts across
-- audit logs, retries, and operator diagnostics.
ALTER TABLE "RadiusAccounting" ADD COLUMN "correlationId" TEXT;
CREATE INDEX "RadiusAccounting_correlationId_idx" ON "RadiusAccounting"("correlationId");

ALTER TABLE "EnforcementLog" ADD COLUMN "correlationId" TEXT;
ALTER TABLE "EnforcementLog" ADD COLUMN "durationMs" INTEGER;
CREATE INDEX "EnforcementLog_correlationId_idx" ON "EnforcementLog"("correlationId");

ALTER TABLE "FupEvent" ADD COLUMN "correlationId" TEXT;
CREATE INDEX "FupEvent_correlationId_idx" ON "FupEvent"("correlationId");
