import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { getAdCreative, headAdCreative, isSeaweedFsStorageEnabled, putAdCreative } from "@/lib/seaweedfs-s3";

const ASSET = /^ad-[a-f0-9]{16}\.webp$/i;
const APPLY = process.argv.includes("--apply");
const MAX_CREATIVE_BYTES = 2 * 1024 * 1024;
const SOURCE_DIR = path.join(process.cwd(), "public", "uploads", "ads");

function digest(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function main() {
  if (!isSeaweedFsStorageEnabled()) {
    throw new Error("Set AD_CREATIVE_STORAGE_DRIVER=seaweedfs before running this migration");
  }
  const entries = await readdir(SOURCE_DIR, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const candidates = entries.filter((entry) => entry.isFile() && ASSET.test(entry.name));
  let referenced = 0;
  let migrated = 0;
  let alreadyMigrated = 0;
  let failures = 0;

  console.log(`mode=${APPLY ? "APPLY" : "DRY_RUN"} candidates=${candidates.length}`);
  for (const entry of candidates) {
    const name = entry.name;
    const legacyUrl = `/uploads/ads/${name}`;
    const objectUrl = `/api/ads/creative/${name}`;
    const stat = await lstat(path.join(SOURCE_DIR, name));
    if (!stat.isFile() || stat.isSymbolicLink()) continue;

    const rows = await db.advertisementPlacement.count({ where: { creativeImageUrl: legacyUrl } });
    if (!rows) continue;
    referenced += rows;

    try {
      if (stat.size > MAX_CREATIVE_BYTES) {
        throw new Error("legacy creative exceeds the supported 2 MiB size limit");
      }
      const source = new Uint8Array(await readFile(path.join(SOURCE_DIR, name)));
      if (source.byteLength > MAX_CREATIVE_BYTES) {
        throw new Error("legacy creative exceeds the supported 2 MiB size limit");
      }
      const existing = await getAdCreative(name);
      if (existing) {
        if (digest(existing) !== digest(source)) {
          throw new Error("destination object exists with different content; refusing to overwrite");
        }
        alreadyMigrated += 1;
      } else {
        if (!APPLY) {
          console.log(`would-upload ${name} references=${rows} bytes=${source.byteLength}`);
          continue;
        }
        await putAdCreative(name, source);
        const verified = await getAdCreative(name);
        if (!verified || digest(verified) !== digest(source) || !(await headAdCreative(name))) {
          throw new Error("SeaweedFS read-after-write checksum verification failed");
        }
      }

      if (!APPLY) {
        console.log(`would-update ${name} references=${rows} bytes=${source.byteLength}`);
        continue;
      }

      await db.$transaction(async (tx) => {
        // Only move rows that still point at the legacy URL. A concurrent
        // operator edit to another creative is never overwritten.
        await tx.advertisementPlacement.updateMany({
          where: { creativeImageUrl: legacyUrl },
          data: { creativeImageUrl: objectUrl },
        });
      });
      migrated += 1;
      console.log(`migrated ${name} references=${rows} bytes=${source.byteLength}`);
    } catch (error) {
      failures += 1;
      console.error(JSON.stringify({ event: "ad_creative_migration.asset_failed", asset: name, errorName: error instanceof Error ? error.name : "UNKNOWN" }));
    }
  }

  console.log(JSON.stringify({ mode: APPLY ? "apply" : "dry-run", candidates: candidates.length, referenced, migrated, alreadyMigrated, failures }));
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "ad_creative_migration.failed", errorName: error instanceof Error ? error.name : "UNKNOWN" }));
  process.exitCode = 1;
}).finally(async () => {
  await db.$disconnect();
});
