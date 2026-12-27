// Audit helper (SRS §12) — actor, action, timestamp, target, before/after, correlation

import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import type { Prisma } from "@/lib/prisma-client";

export type AuditOptions = {
  actor: SessionUser | null;
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  source?: string;
  correlationId?: string;
};

function auditData(
  opts: AuditOptions,
): Prisma.AuditLogUncheckedCreateInput {
  return {
    actorType: opts.actor
      ? opts.actor.role === "AGENT"
        ? "AGENT"
        : "STAFF"
      : "SYSTEM",
    actorId: opts.actor?.userId ?? null,
    actorName: opts.actor?.name ?? "system",
    action: opts.action,
    entityType: opts.entityType,
    entityId: opts.entityId,
    beforeJson: opts.before === undefined ? null : JSON.stringify(opts.before),
    afterJson: opts.after === undefined ? null : JSON.stringify(opts.after),
    source: opts.source ?? "admin_console",
    correlationId: opts.correlationId ?? null,
  };
}

/** Write an audit event inside the caller's existing transaction. */
export async function auditInTx(
  tx: Prisma.TransactionClient,
  opts: AuditOptions,
): Promise<void> {
  await tx.auditLog.create({ data: auditData(opts) });
}

/** Standalone audit write for operations without a shared business transaction. */
export async function audit(opts: AuditOptions): Promise<void> {
  await db.auditLog.create({ data: auditData(opts) });
}

export function newCorrelationId(prefix = "corr"): string {
  // Process-local counters collide across replicas/restarts. UUID-backed IDs
  // remain unique when RADIUS, workers and API requests run on different nodes.
  return `${prefix}-${randomUUID()}`;
}
