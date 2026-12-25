import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { auditInTx } from "@/lib/audit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.refund");
    let body: Record<string, unknown>;
    try { body = await req.json() as Record<string, unknown>; }
    catch { throw new ApiError("VALIDATION", "Request body must be valid JSON", 400); }
    const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!jobId || jobId.length > 64) throw new ApiError("VALIDATION", "A valid jobId is required");
    if (reason.length < 12 || reason.length > 500) throw new ApiError("VALIDATION", "A retry reason of 12-500 characters is required");

    const job = await db.$transaction(async (tx) => {
      const current = await tx.hotspotDisconnectJob.findUnique({ where: { id: jobId } });
      if (!current) throw new ApiError("NOT_FOUND", "Disconnect job not found", 404);
      if (current.status !== "ESCALATED") throw new ApiError("INVALID_STATUS", "Only escalated disconnect jobs can be manually retried", 409);
      const changed = await tx.hotspotDisconnectJob.updateMany({
        where: { id: current.id, status: "ESCALATED", attempts: current.attempts },
        data: { status: "PENDING", attempts: 0, nextAttemptAt: new Date(), resolvedAt: null, lastError: current.lastError ? "Previous NAS enforcement attempt failed; details are available in worker diagnostics." : null },
      });
      if (changed.count !== 1) throw new ApiError("CONCURRENT_MODIFICATION", "Disconnect job changed concurrently", 409);
      const updated = await tx.hotspotDisconnectJob.findUniqueOrThrow({ where: { id: current.id } });
      await auditInTx(tx, {
        actor: user, action: "HOTSPOT_DISCONNECT_MANUAL_RETRY",
        entityType: "HotspotDisconnectJob", entityId: current.id,
        before: { status: current.status, attempts: current.attempts, lastErrorPresent: Boolean(current.lastError), lastErrorClass: current.lastError ? "EnforcementFailure" : null },
        after: { status: updated.status, reason, attemptsReset: true, sourceReference: current.sourceReference },
        source: "STAFF_API",
      });
      return updated;
    });
    return ok({ job, message: "Disconnect job returned to the retry queue. A real NAS acknowledgement is still required." });
  });
}
