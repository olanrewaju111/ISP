import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";

const GENERATED_ASSET = /^ad-[a-f0-9]{16}\.webp$/i;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DELETE_PER_RUN = 100;

export type AdCreativeCleanupResult = {
  scanned: number;
  referenced: number;
  removed: number;
  bytesRemoved: number;
};

/**
 * Remove only old, unreferenced files created by the ad upload endpoint.
 * A 30-day grace period prevents a long-open operator form from losing an
 * uploaded-but-not-yet-attached creative. Referenced assets are never deleted;
 * unrelated files and symlinks are ignored.
 */
export async function cleanupOrphanedAdCreatives(
  now = new Date(),
  retentionMs = DEFAULT_RETENTION_MS,
  directory = path.join(process.cwd(), "public", "uploads", "ads"),
): Promise<AdCreativeCleanupResult> {
  let entries;
  try {
    entries = await readdir(/*turbopackIgnore: true*/ directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { scanned: 0, referenced: 0, removed: 0, bytesRemoved: 0 };
    }
    throw error;
  }

  const candidates = entries.filter((entry) => entry.isFile() && GENERATED_ASSET.test(entry.name));
  const referencedRows = await db.advertisementPlacement.findMany({
    where: { creativeImageUrl: { startsWith: "/uploads/ads/" } },
    select: { creativeImageUrl: true },
  });
  const referenced = new Set(referencedRows.map((row) => row.creativeImageUrl).filter((url): url is string => Boolean(url)));
  const cutoff = now.getTime() - Math.max(0, retentionMs);
  let removed = 0;
  let bytesRemoved = 0;

  for (const entry of candidates) {
    if (removed >= MAX_DELETE_PER_RUN) break;
    const publicPath = `/uploads/ads/${entry.name}`;
    if (referenced.has(publicPath)) continue;

    const absolutePath = path.join(/*turbopackIgnore: true*/ directory, entry.name);
    const file = await lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!file || !file.isFile() || file.mtimeMs > cutoff) continue;

    // Re-check references immediately before unlinking. The long grace window
    // makes reuse unlikely; this second read narrows the remaining race window.
    const newlyReferenced = await db.advertisementPlacement.findFirst({
      where: { creativeImageUrl: publicPath },
      select: { id: true },
    });
    if (newlyReferenced) continue;

    let didRemove = false;
    await unlink(absolutePath).then(() => {
      didRemove = true;
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (didRemove) {
      removed += 1;
      bytesRemoved += file.size;
    }
  }

  return {
    scanned: candidates.length,
    referenced: referenced.size,
    removed,
    bytesRemoved,
  };
}
