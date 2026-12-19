-- Preserve the original NAS Acct-Session-Id separately from the platform's
-- stable Acct-Unique-Session-Id key so live sessions can be targeted with RFC 5176.
ALTER TABLE "RadiusSession"
ADD COLUMN "acctSessionId" TEXT;
