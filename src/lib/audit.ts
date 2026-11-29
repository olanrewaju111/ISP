// Audit helper (SRS §12) — actor, action, timestamp, target, before/after, correlation
import { db } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";

export async function audit(opts: {
  actor: SessionUser | null;
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  source?: string;
  correlationId?: string;
}): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: opts.actor ? (opts.actor.role === "AGENT" ? "AGENT" : "STAFF") : "SYSTEM",
      actorId: opts.actor?.userId ?? null,
      actorName: opts.actor?.name ?? "system",
      action: opts.action,
      entityType: opts.entityType,
      entityId: opts.entityId,
      beforeJson: opts.before === undefined ? null : JSON.stringify(opts.before),
      afterJson: opts.after === undefined ? null : JSON.stringify(opts.after),
      source: opts.source ?? "admin_console",
      correlationId: opts.correlationId ?? null,
    },
  });
}

let corrCounter = 0;
export function newCorrelationId(prefix = "corr"): string {
  return `${prefix}-${Date.now().toString(36)}-${(++corrCounter).toString(36)}`;
}
