import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  deleteAdCreative,
  getAdCreative,
  putAdCreative,
} from "@/lib/seaweedfs-s3";

type Manifest = { key: string; sha256: string; bytes: number };

const manifestPath = process.env.SEAWEEDFS_RESTORE_MANIFEST;
if (!manifestPath) throw new Error("SEAWEEDFS_RESTORE_MANIFEST is required");

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// Deterministic bytes make the backup fixture reproducible while the unique
// object key prevents collisions between concurrent CI runs.
const payload = new Uint8Array(
  Buffer.from(
    "myWorldConnect SeaweedFS cold-volume-backup fixture v1\n" +
      "The object must survive a stopped container and a fresh restored volume.\n",
  ),
);

async function createFixture() {
  const key = `ad-${randomBytes(8).toString("hex")}.webp`;
  await putAdCreative(key, payload);
  const manifest: Manifest = {
    key,
    sha256: digest(payload),
    bytes: payload.byteLength,
  };
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  console.log(JSON.stringify({ ok: true, phase: "backup-source-created", ...manifest }));
}

async function verifyRestore() {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
  if (
    !/^ad-[a-f0-9]{16}\.webp$/.test(manifest.key) ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
    !Number.isSafeInteger(manifest.bytes) ||
    manifest.bytes < 1
  ) {
    throw new Error("SeaweedFS restore manifest is invalid");
  }
  const restored = await getAdCreative(manifest.key);
  if (!restored) throw new Error("Restored SeaweedFS volume is missing the fixture object");
  const actual = digest(restored);
  if (restored.byteLength !== manifest.bytes || actual !== manifest.sha256) {
    throw new Error("Restored SeaweedFS object length or SHA-256 does not match the backup manifest");
  }
  console.log(JSON.stringify({
    ok: true,
    phase: "restored-object-verified",
    key: manifest.key,
    bytes: restored.byteLength,
    sha256: actual,
  }));
  await deleteAdCreative(manifest.key);
}

async function main() {
  const phase = process.argv[2];
  if (phase === "create") return createFixture();
  if (phase === "verify") return verifyRestore();
  throw new Error("Usage: bun scripts/dev/verify-seaweedfs-volume-restore.ts <create|verify>");
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "seaweedfs.volume_restore_verification_failed", errorName: error instanceof Error ? error.name : "UnknownError" }));
  process.exitCode = 1;
});
