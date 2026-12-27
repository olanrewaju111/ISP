import { PrismaClient } from "../../src/lib/prisma-client";
import { decryptNasSecret, encryptNasSecret, isEncryptedNasSecret } from "@/lib/nas-credentials";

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
  // Validate every pre-existing ciphertext before writing anything. A prefix
  // alone is not proof of a valid GCM tag or the expected NAS/field binding.
  for (const row of rows) {
    if (row.apiSecret && isEncryptedNasSecret(row.apiSecret)) decryptNasSecret(row.apiSecret, `${row.code}:api`);
    if (row.coaSecret && isEncryptedNasSecret(row.coaSecret)) decryptNasSecret(row.coaSecret, `${row.code}:coa`);
  }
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
    for (const row of remaining) {
      if (row.apiSecret && decryptNasSecret(row.apiSecret, `${row.code}:api`) === null) throw new Error(`API credential verification failed for ${row.code}`);
      if (row.coaSecret && decryptNasSecret(row.coaSecret, `${row.code}:coa`) === null) throw new Error(`CoA credential verification failed for ${row.code}`);
    }
    console.log(`Encrypted ${pending.length} credentials; verified every stored ciphertext and NAS/field binding.`);
  }
} finally {
  await db.$disconnect();
}
