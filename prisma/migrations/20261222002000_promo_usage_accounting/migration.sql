ALTER TABLE "Subscription"
  ADD COLUMN "promoDownloadUsedMb" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "promoUploadUsedMb" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "Subscription"
  ADD CONSTRAINT "Subscription_promo_usage_nonnegative_check"
  CHECK (
    "promoDataMb" >= 0
    AND "promoDataUsedMb" >= 0
    AND "promoDownloadUsedMb" >= 0
    AND "promoUploadUsedMb" >= 0
    AND "promoDataUsedMb" <= "promoDataMb" + 0.000001
    AND "promoDownloadUsedMb" + "promoUploadUsedMb" <= "promoDataUsedMb" + 0.000001
  );
