import { PrismaClient } from "@prisma/client";
import { encryptNasSecret, isEncryptedNasSecret } from "@/lib/nas-credentials";

const db = new PrismaClient();
const apply = process.argv.includes("--apply");

try {
  if (!/^[0-9a-fA-F]{64}$/.test(process.env.HFX_NAS_CREDENTIAL_KEY ?? "")) {
    throw new Error("HFX_NAS_CREDENTIAL_KEY must be a 64-character hex-encoded 32-byte key");
  }

  const rows = await db.nASDevice.findMany({
    select: { id: true, code: true, apiSecret: true, coaSecret: true },
    orderBy: { code: "asc" },
  });
  const pending = rows.flatMap((row) => [
    ...(row.apiSecret && !isEncryptedNasSecret(row.apiSecret) ? [{ id: row.id, code: row.code, field: "apiSecret" as const, value: row.apiSecret }] : []),
    ...(row.coaSecret && !isEncryptedNasSecret(row.coaSecret) ? [{ id: row.id, code: row.code, field: "coaSecret" as const, value: row.coaSecret }] : []),
  ]);

  console.log(`NAS rows scanned: ${rows.length}; plaintext credentials to encrypt: ${pending.length}`);
  if (!apply) {
    console.log("DRY RUN only. Re-run with --apply after backing up the database and securely preserving HFX_NAS_CREDENTIAL_KEY.");
    process.exitCode = 0;
  } else {
    // One transaction: either every legacy credential is encrypted or none is.
    if (pending.length) {
      await db.$transaction(
        pending.map((item) => db.nASDevice.update({
          where: { id: item.id },
          data: { [item.field]: encryptNasSecret(item.value, `${item.code}:${item.field === "apiSecret" ? "api" : "coa"}`) },
        })),
      );
    }
    const remaining = await db.nASDevice.findMany({ select: { code: true, apiSecret: true, coaSecret: true } });
    const plaintextRemaining = remaining.flatMap((row) => [
      ...(row.apiSecret && !isEncryptedNasSecret(row.apiSecret) ? [`${row.code}:apiSecret`] : []),
      ...(row.coaSecret && !isEncryptedNasSecret(row.coaSecret) ? [`${row.code}:coaSecret`] : []),
    ]);
    if (plaintextRemaining.length) throw new Error(`Migration verification failed; plaintext remains: ${plaintextRemaining.join(", ")}`);
    console.log(`Encrypted ${pending.length} credentials; verification found zero plaintext NAS credentials.`);
  }
} finally {
  await db.$disconnect();
}
