-- Keep RouterOS management-plane reachability separate from RADIUS NAS activity.
ALTER TABLE "NASDevice"
ADD COLUMN "managementLastSeenAt" TIMESTAMP(3);
