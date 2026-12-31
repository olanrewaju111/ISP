import { createHash, randomBytes } from "node:crypto";
import {
  deleteAdCreative,
  getAdCreative,
  headAdCreative,
  isSeaweedFsStorageEnabled,
  putAdCreative,
} from "@/lib/seaweedfs-s3";

const key = `ad-${randomBytes(8).toString("hex")}.webp`;
const payload = new Uint8Array(Buffer.from("myWorldConnect SeaweedFS S3 integration smoke test"));
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  if (!isSeaweedFsStorageEnabled()) throw new Error("SeaweedFS storage driver is not enabled");
  let uploaded = false;
  try {
    await putAdCreative(key, payload);
    uploaded = true;
    if (!(await headAdCreative(key))) throw new Error("HEAD did not find the uploaded object");
    const downloaded = await getAdCreative(key);
    if (!downloaded || digest(downloaded) !== digest(payload)) {
      throw new Error("GET checksum did not match the uploaded payload");
    }
    await deleteAdCreative(key);
    uploaded = false;
    if (await headAdCreative(key)) throw new Error("Object still exists after DELETE");
    const allowedBucket = process.env.SEAWEEDFS_S3_BUCKET;
    if (!allowedBucket) throw new Error("SeaweedFS bucket is missing from the smoke-test environment");
    const deniedKey = `ad-${randomBytes(8).toString("hex")}.webp`;
    let crossBucketDenied = false;
    try {
      process.env.SEAWEEDFS_S3_BUCKET = "mwc-app-must-not-create";
      await putAdCreative(deniedKey, payload);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("HTTP 403") || !error.message.includes("AccessDenied")) throw error;
      crossBucketDenied = true;
    } finally {
      process.env.SEAWEEDFS_S3_BUCKET = allowedBucket;
    }
    if (!crossBucketDenied) {
      await deleteAdCreative(deniedKey).catch(() => undefined);
      throw new Error("SeaweedFS application identity unexpectedly wrote outside its advertising bucket");
    }
    console.log(JSON.stringify({
      ok: true,
      key,
      bytes: payload.byteLength,
      operations: ["PUT", "HEAD", "GET", "DELETE", "HEAD-missing", "nonexistent-bucket-not-auto-created"],
    }));
  } finally {
    if (uploaded) await deleteAdCreative(key).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "seaweedfs.s3_smoke_failed", errorName: error instanceof Error ? error.name : "UnknownError" }));
  process.exitCode = 1;
});
