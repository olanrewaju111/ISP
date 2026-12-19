/**
 * Bounded cleanup for expired hotspot recovery challenges.
 *
 * Run from cron/systemd timer; never from a public request path:
 *   bun run maintenance:hotspot-recovery-cleanup
 *
 * Deletes at most 5,000 rows per invocation (10 batches × 500). Challenges
 * remain available for forensic review for at least 24 hours after creation.
 * Recovery credential rows are intentionally retained.
 */
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const RETENTION_HOURS = 24;
const BATCH_SIZE = 500;
const MAX_BATCHES = 10;

async function main() {
  const cutoff = new Date(Date.now() - RETENTION_HOURS * 60 * 60_000);
  let deleted = 0;

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await db.hotspotRecoveryChallenge.findMany({
      where: { expiresAt: { lt: cutoff }, createdAt: { lt: cutoff } },
      orderBy: { createdAt: "asc" },
      take: BATCH_SIZE,
      select: { id: true },
    });
    if (rows.length === 0) break;

    const result = await db.hotspotRecoveryChallenge.deleteMany({
      where: { id: { in: rows.map((row) => row.id) }, expiresAt: { lt: cutoff } },
    });
    deleted += result.count;
    if (rows.length < BATCH_SIZE) break;
  }

  console.log(JSON.stringify({
    task: "hotspot-recovery-cleanup",
    deleted,
    retentionHours: RETENTION_HOURS,
    batchSize: BATCH_SIZE,
    maxBatches: MAX_BATCHES,
    cutoff: cutoff.toISOString(),
  }));
}

try {
  await main();
} catch (error) {
  console.error("Hotspot recovery cleanup failed:", error);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
