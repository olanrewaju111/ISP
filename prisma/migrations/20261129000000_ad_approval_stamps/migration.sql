-- §45 approval-flow reviewer stamps, applied incrementally (BR-042).
-- The 20261119000000_init migration was generated before the approval round
-- and ships the pre-approval shape: no approvedBy/approvedAt reviewer stamps,
-- no placement createdBy, and AdvertisementPlacement.status defaulting to
-- ACTIVE. A fresh `prisma migrate deploy` must land on the SAME schema the
-- approval round produced via `prisma db push` on dev — else Docker
-- deployments run a Prisma client whose columns do not exist (500s on every
-- approval action) and the creative-less ACTIVE default silently resurrects
-- the approval-gate bypass. Generated with:
--   bunx prisma migrate diff \
--     --from-schema-datamodel <pre-§45 datamodel> \
--     --to-schema-datamodel prisma/schema.postgres.prisma --script

-- AlterTable
ALTER TABLE "AdvertisingCampaign" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "approvedBy" TEXT;

-- AlterTable
ALTER TABLE "AdvertisementPlacement" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "approvedBy" TEXT,
ADD COLUMN     "createdBy" TEXT NOT NULL DEFAULT 'system',
ALTER COLUMN "status" SET DEFAULT 'PENDING_APPROVAL';
