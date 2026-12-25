// GET/POST /api/mobile/services — My Services (UI-UX §6.5) + approved service
// creation workflow from the Buy flow (UI-UX 6.6: select existing service or create).
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { buildServiceSummary } from "@/lib/customer-view";
import { auditInTx } from "@/lib/audit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { maxNumericSuffix } from "@/lib/sequence";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const services = await db.service.findMany({ where: { customerAccountId: ctx.account.id }, orderBy: { createdAt: "asc" }, take: 100 });
    const summaries = await Promise.all(services.map((s) => buildServiceSummary(s.id)));
    return ok({ services: summaries });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    // Sweep round 3: this was the only unauthenticated-cost mutation on the
    // mobile rail with neither rate limit nor count cap — a stolen cookie could
    // mint thousands of rows and amplify every home/services read.
    await enforceRateLimit(`svc-create:${ctx.account.id}`, 5, 60_000);
    const body = await req.json();
    const type = ["PPPOE", "HOTSPOT", "STARLINK_KIT", "DEDICATED"].includes(String(body.type)) ? String(body.type) : "PPPOE";
    if (!body.name || !body.locationText) throw new ApiError("VALIDATION", "name and locationText are required");

    // The service-count cap and insert must share one serializable transaction.
    // A preflight count followed by a separate create lets concurrent requests
    // all pass at 11/12 services and exceed the account limit.
    let service: Awaited<ReturnType<typeof db.service.create>> | null = null;
    for (let attempt = 0; attempt < 5 && !service; attempt++) {
      try {
        service = await db.$transaction(async (tx) => {
          const owned = await tx.service.count({ where: { customerAccountId: ctx.account.id } });
          if (owned >= 12) {
            throw new ApiError("VALIDATION", "You already have 12 service lines — contact support to add more");
          }

          // §43: prefix-scoped scan + maxNumericSuffix — the take-12 string-desc
          // window starves on non-numeric HFX-S- sibling rows (live REF_EXHAUSTED
          // outage; see src/lib/sequence.ts).
          const recent = await tx.service.findMany({
            where: { code: { startsWith: "HFX-S-" } },
            select: { code: true },
          });
          const seq = maxNumericSuffix(recent, "HFX-S-") + 1 + attempt;
          // network identity is assigned at install; self-service services get a provisional one
          const created = await tx.service.create({
            data: {
              code: `HFX-S-${String(seq).padStart(4, "0")}`,
              customerAccountId: ctx.account.id,
              type,
              name: String(body.name).slice(0, 80),
              locationText: String(body.locationText).slice(0, 160),
              nasDeviceId: null, // assigned during install (FR-SVC-007)
              networkIdentity: `${ctx.account.accountNumber.toLowerCase().replace("hfx-a-", "cust")}.svc${Date.now().toString(36)}${attempt}`,
              status: "PENDING_INSTALL",
              notes: body.notes ? String(body.notes).slice(0, 300) : "Created via customer mobile app",
            },
          });
          // Keep the audit record in the same transaction as the service. A
          // post-commit audit failure otherwise returns HTTP 500 after the
          // service already exists, encouraging duplicate customer retries.
          await auditInTx(tx, {
            actor: null,
            action: "SERVICE_CREATE",
            entityType: "Service",
            entityId: created.id,
            after: { code: created.code, by: ctx.portalUser.email, source: "customer_app" },
            source: "customer_app",
          });
          return created;
        }, process.env.DATABASE_URL?.startsWith("file:") ? undefined : { isolationLevel: "Serializable" });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        const code = (err as { code?: string }).code;
        if (code !== "P2002" && code !== "P2034") throw err;
      }
    }
    if (!service) throw new ApiError("VALIDATION", "Could not allocate a service code — try again", 503);
    return ok({ service: await buildServiceSummary(service.id) }, 201);
  });
}
