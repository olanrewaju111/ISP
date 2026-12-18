-- Store the client-facing RouterOS HotSpot address separately from the NAS RADIUS source IP.
ALTER TABLE "NASDevice" ADD COLUMN "hotspotAddress" TEXT;
