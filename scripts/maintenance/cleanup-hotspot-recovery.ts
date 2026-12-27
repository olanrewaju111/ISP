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
import { PrismaClient } from "../../src/lib/prisma-client";
import { randomUUID } from "node:crypto";
import { logEvent } from "../../src/lib/observability";

const db = new PrismaClient();
const RETENTION_HOURS = 24;
const BATCH_SIZE = 500;
const MAX_BATCHES = 10;

async function main() {
  const started = Date.now();
  const runId = randomUUID();
  logEvent("info", "cron", "hotspot-recovery-cleanup.started", { runId, retentionHours: RETENTION_HOURS, batchSize: BATCH_SIZE, maxBatches: MAX_BATCHES });
  const cutoff = new Date(Date.now() - RETENTION_HOURS * 60 * 60_000);
  let deleted = 0;

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await db.hotspotRecoveryChallenge.findMany({
      where: { expiresAt: { lt: cutoff }, createdAt: { lt: cutoff } },
      orderBy: { createdAt: "asc" },
      take: BATCH_SIZE,
      select: { id: true },
    });
    if (rows.length === 0) { logEvent("debug", "cron", "hotspot-recovery-cleanup.batch_empty", { runId, batch: batch + 1 }); break; }

    const result = await db.hotspotRecoveryChallenge.deleteMany({
      where: { id: { in: rows.map((row) => row.id) }, expiresAt: { lt: cutoff } },
    });
    deleted += result.count;
    logEvent("info", "cron", "hotspot-recovery-cleanup.batch_completed", { runId, batch: batch + 1, selected: rows.length, deleted: result.count, deletedTotal: deleted });
    if (rows.length < BATCH_SIZE) break;
  }

  logEvent("info", "cron", "hotspot-recovery-cleanup.completed", { runId, durationMs: Date.now() - started, deleted, retentionHours: RETENTION_HOURS, batchSize: BATCH_SIZE, maxBatches: MAX_BATCHES });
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
  logEvent("error", "cron", "hotspot-recovery-cleanup.failed", { errorName: error instanceof Error ? error.name : "unknown" });
  console.error("Hotspot recovery cleanup failed; inspect structured cron diagnostics.");
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
