// Enforcement log — isolated module to avoid network.ts ↔ fup.ts import cycle
import { db } from "@/lib/db";
import { newCorrelationId } from "@/lib/audit";

/** FR-GW-006: record enforcement requests and outcomes through the adapter boundary (BR-025). */
export async function recordEnforcement(opts: {
  subscriptionId?: string;
  nasDeviceId?: string | null;
  operation: "PROVISION" | "COA_SPEED_CHANGE" | "DISCONNECT" | "QUOTA_APPLY";
  adapter: string;
  detail?: string;
  status?: string;
  correlationId?: string;
  durationMs?: number;
}): Promise<string> {
  const log = await db.enforcementLog.create({
    data: {
      subscriptionId: opts.subscriptionId ?? null,
      nasDeviceId: opts.nasDeviceId ?? null,
      operation: opts.operation,
      adapter: opts.adapter,
      detail: opts.detail,
      status: opts.status ?? "SUCCESS",
      attempts: 1,
      correlationId: opts.correlationId ?? newCorrelationId("enf"),
      durationMs: opts.durationMs ?? null,
    },
  });
  return log.id;
}
