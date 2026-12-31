import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { db } from "@/lib/db";
import { deleteAdCreative, getAdCreative, putAdCreative } from "@/lib/seaweedfs-s3";

const directory = path.join(process.cwd(), "public", "uploads", "ads");
const migration = path.join(process.cwd(), "scripts", "maintenance", "migrate-ad-creatives-to-seaweedfs.ts");
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const successKey = `ad-${randomUUID().replace(/-/g, "").slice(0, 16)}.webp`;
const conflictKey = `ad-${randomUUID().replace(/-/g, "").slice(0, 16)}.webp`;
const oversizedKey = `ad-${randomUUID().replace(/-/g, "").slice(0, 16)}.webp`;
const successUrl = `/uploads/ads/${successKey}`;
const conflictUrl = `/uploads/ads/${conflictKey}`;
const oversizedUrl = `/uploads/ads/${oversizedKey}`;
const successObjectUrl = `/api/ads/creative/${successKey}`;
const conflictObjectUrl = `/api/ads/creative/${conflictKey}`;
const successPath = path.join(directory, successKey);
const conflictPath = path.join(directory, conflictKey);
const oversizedPath = path.join(directory, oversizedKey);
const runMigration = (apply: boolean) => {
  const result = spawnSync("bun", [migration, ...(apply ? ["--apply"] : [])], {
    cwd: process.cwd(),
    env: process.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
};

let advertiserId: string | undefined;
let campaignId: string | undefined;
let placementIds: string[] = [];
let sourceCreated = false;
let conflictObjectCreated = false;

try {
  await mkdir(directory, { recursive: true });
  const sourceBytes = await sharp({
    create: { width: 3, height: 2, channels: 3, background: { r: 12, g: 34, b: 56 } },
  }).webp().toBuffer();
  const differentBytes = await sharp({
    create: { width: 3, height: 2, channels: 3, background: { r: 90, g: 80, b: 70 } },
  }).webp().toBuffer();

  await writeFile(successPath, sourceBytes, { flag: "wx", mode: 0o600 });
  await writeFile(conflictPath, sourceBytes, { flag: "wx", mode: 0o600 });
  await writeFile(oversizedPath, Buffer.alloc(2 * 1024 * 1024 + 1), { flag: "wx", mode: 0o600 });
  sourceCreated = true;

  const advertiser = await db.advertiser.create({ data: { name: `SeaweedFS migration QA ${suffix}` } });
  advertiserId = advertiser.id;
  const campaign = await db.advertisingCampaign.create({
    data: { advertiserId, name: `SeaweedFS migration QA ${suffix}` },
  });
  campaignId = campaign.id;
  const placements = await Promise.all([
    db.advertisementPlacement.create({ data: { campaignId, surface: "CAPTIVE_PORTAL", name: "migration QA A", creativeImageUrl: successUrl } }),
    db.advertisementPlacement.create({ data: { campaignId, surface: "CUSTOMER_APP", name: "migration QA B", creativeImageUrl: successUrl } }),
    db.advertisementPlacement.create({ data: { campaignId, surface: "CAPTIVE_PORTAL", name: "migration conflict QA", creativeImageUrl: conflictUrl } }),
    db.advertisementPlacement.create({ data: { campaignId, surface: "CUSTOMER_APP", name: "migration oversized QA", creativeImageUrl: oversizedUrl } }),
  ]);
  placementIds = placements.map((placement) => placement.id);

  await putAdCreative(conflictKey, differentBytes);
  conflictObjectCreated = true;

  const dryRun = runMigration(false);
  assert.equal(dryRun.status, 1, `dry-run should report the deliberate destination conflict:\n${dryRun.output}`);
  assert.match(dryRun.output, new RegExp(`"event":"ad_creative_migration.asset_failed","asset":"${conflictKey}","errorName":"Error"`));
  assert.match(dryRun.output, new RegExp(`"event":"ad_creative_migration.asset_failed","asset":"${oversizedKey}","errorName":"Error"`));
  assert.doesNotMatch(dryRun.output, /destination object exists with different content|legacy creative exceeds the supported 2 MiB size limit/);
  const afterDryRun = await db.advertisementPlacement.findMany({ where: { id: { in: placementIds } } });
  assert.equal(afterDryRun.filter((row) => row.creativeImageUrl === successUrl).length, 2, "dry-run changed successful references");
  assert.equal(afterDryRun.find((row) => row.creativeImageUrl === conflictUrl)?.creativeImageUrl, conflictUrl, "dry-run changed conflict reference");
  assert.equal(afterDryRun.find((row) => row.creativeImageUrl === oversizedUrl)?.creativeImageUrl, oversizedUrl, "dry-run changed oversized reference");
  assert.equal(await getAdCreative(successKey), null, "dry-run unexpectedly uploaded the successful object");
  assert.equal(await getAdCreative(oversizedKey), null, "dry-run unexpectedly uploaded the oversized object");

  const apply = runMigration(true);
  assert.equal(apply.status, 1, `migration should report the deliberate destination conflict:\n${apply.output}`);
  assert.match(apply.output, new RegExp(`"event":"ad_creative_migration.asset_failed","asset":"${conflictKey}","errorName":"Error"`));
  assert.match(apply.output, new RegExp(`"event":"ad_creative_migration.asset_failed","asset":"${oversizedKey}","errorName":"Error"`));
  assert.doesNotMatch(apply.output, /destination object exists with different content|legacy creative exceeds the supported 2 MiB size limit/);
  const afterApply = await db.advertisementPlacement.findMany({ where: { id: { in: placementIds } } });
  assert.equal(afterApply.filter((row) => row.creativeImageUrl === successObjectUrl).length, 2, "successful object references were not migrated");
  assert.equal(afterApply.find((row) => row.id === placements[2].id)?.creativeImageUrl, conflictUrl, "conflicting object reference was changed");
  assert.equal(afterApply.find((row) => row.id === placements[3].id)?.creativeImageUrl, oversizedUrl, "oversized creative reference was changed");
  assert.equal(await getAdCreative(oversizedKey), null, "apply unexpectedly uploaded the oversized object");
  const uploaded = await getAdCreative(successKey);
  assert.ok(uploaded, "migrated object is missing");
  assert.deepEqual(Buffer.from(uploaded), await readFile(successPath), "migrated object bytes differ from source");
  assert.ok((await readFile(successPath)).length > 0, "migration deleted the legacy source file");

  // Simulate a rollback of the DB references while retaining both object and
  // source. Re-running apply must reuse the matching object and repair refs.
  await db.advertisementPlacement.updateMany({
    where: { id: { in: placements.slice(0, 2).map((placement) => placement.id) } },
    data: { creativeImageUrl: successUrl },
  });
  await db.advertisementPlacement.deleteMany({ where: { id: { in: [placements[2].id, placements[3].id] } } });
  placementIds = placementIds.slice(0, 2);
  await rm(conflictPath, { force: true });
  await rm(oversizedPath, { force: true });
  const retry = runMigration(true);
  assert.equal(retry.status, 0, `idempotent migration retry failed:\n${retry.output}`);
  const afterRetry = await db.advertisementPlacement.findMany({ where: { id: { in: placements.slice(0, 2).map((placement) => placement.id) } } });
  assert.ok(afterRetry.every((row) => row.creativeImageUrl === successObjectUrl), "retry did not restore all matching references");
  assert.ok((await readFile(successPath)).length > 0, "retry deleted the legacy source file");

  // A placement may be created after an earlier migration pass has already
  // scanned this filename. Because the legacy source is retained, a later
  // apply must discover and migrate that late reference without re-uploading
  // or changing the already-verified object.
  const latePlacement = await db.advertisementPlacement.create({
    data: {
      campaignId,
      surface: "CAPTIVE_PORTAL",
      name: "migration late-reference QA",
      creativeImageUrl: successUrl,
    },
  });
  placementIds.push(latePlacement.id);
  const lateRetry = runMigration(true);
  assert.equal(lateRetry.status, 0, `late-reference migration retry failed:\\n${lateRetry.output}`);
  const afterLateRetry = await db.advertisementPlacement.findUnique({ where: { id: latePlacement.id } });
  assert.equal(afterLateRetry?.creativeImageUrl, successObjectUrl, "late-created placement was not migrated on rerun");
  assert.ok((await readFile(successPath)).length > 0, "late-reference retry deleted the legacy source file");

  console.log("SeaweedFS migration dry-run, checksum verification, conflict and oversized-file fail-closed, multi-reference update, source retention, idempotent retry, and late-reference reconciliation passed.");
} finally {
  if (placementIds.length) await db.advertisementPlacement.deleteMany({ where: { id: { in: placementIds } } }).catch(() => undefined);
  if (campaignId) await db.advertisingCampaign.delete({ where: { id: campaignId } }).catch(() => undefined);
  if (advertiserId) await db.advertiser.delete({ where: { id: advertiserId } }).catch(() => undefined);
  if (conflictObjectCreated) await deleteAdCreative(conflictKey).catch(() => undefined);
  await deleteAdCreative(successKey).catch(() => undefined);
  if (sourceCreated) {
    await rm(successPath, { force: true }).catch(() => undefined);
    await rm(conflictPath, { force: true }).catch(() => undefined);
    await rm(oversizedPath, { force: true }).catch(() => undefined);
  }
  await db.$disconnect();
}
