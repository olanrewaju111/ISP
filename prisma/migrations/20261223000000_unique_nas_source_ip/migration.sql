-- One RADIUS source IP must identify exactly one registered NAS.
-- Fail explicitly rather than silently choosing an owner if legacy rows collide.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "NASDevice"
    WHERE family(inet("ipAddress")) <> 4
       OR masklen(inet("ipAddress")) <> 32
       OR host(inet("ipAddress")) <> "ipAddress"
  ) THEN
    RAISE EXCEPTION 'Cannot enforce IPv4 NAS source binding: NASDevice.ipAddress contains IPv6, CIDR, host:port or non-canonical values. Correct the rows before migration.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "NASDevice"
    GROUP BY "ipAddress"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce NASDevice.ipAddress uniqueness: duplicate NAS source IPs exist. Resolve duplicates before migration.';
  END IF;
END $$;

CREATE UNIQUE INDEX "NASDevice_ipAddress_key" ON "NASDevice"("ipAddress");
