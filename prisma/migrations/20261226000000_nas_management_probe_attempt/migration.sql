-- Track the latest RouterOS management-plane probe independently of RADIUS activity.
ALTER TABLE "NASDevice"
ADD COLUMN "managementLastAttemptAt" TIMESTAMP(3);

ALTER TABLE "NASDevice"
ADD COLUMN "managementLastAttemptResult" TEXT;

ALTER TABLE "NASDevice"
ADD COLUMN "managementLastAttemptId" TEXT;
