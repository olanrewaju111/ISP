// GET/POST /api/fup — FR-FUP-001..020
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    // FUP data includes customer usage counters — admin/network domain only
    // (matches sidebar visibility: ISP_ADMIN + SUPER_ADMIN).
    await requirePermission(req, "fup.write");
    const [policies, counters, events] = await Promise.all([
      db.fUPPolicy.findMany({
        include: { _count: { select: { products: true, subscriptions: true, counters: true } } },
        orderBy: { createdAt: "asc" },
      }),
      db.fUPCounter.findMany({
        include: {
          subscription: {
            include: { account: { include: { customer: { select: { name: true, code: true } } } }, product: { select: { name: true } } },
          },
          policy: { select: { code: true, name: true, thresholdMb: true, postAction: true, postSpeedKbps: true } },
        },
        orderBy: { lastEvaluatedAt: "desc" },
        take: 40,
      }),
      db.fupEvent.findMany({ orderBy: { createdAt: "desc" }, take: 25 }),
    ]);
    return ok({
      policies: policies.map((p) => ({
        id: p.id, code: p.code, name: p.name, measure: p.measure, period: p.period,
        thresholdGb: +(p.thresholdMb / 1024).toFixed(0), postSpeedKbps: p.postSpeedKbps,
        postAction: p.postAction, notifyThresholds: JSON.parse(p.notifyThresholds || "[]"),
        shared: p.shared, promoDataCountsTowardFup: p.promoDataCountsTowardFup, version: p.version, status: p.status, effectiveFrom: p.effectiveFrom,
        products: p._count.products, subscriptions: p._count.subscriptions, counters: p._count.counters,
      })),
      counters: counters.map((c) => ({
        id: c.id, subscription: c.subscription.reference, customer: c.subscription.account.customer.name,
        product: c.subscription.product.name, periodKey: c.periodKey,
        usedGb: +(c.usedMb / 1024).toFixed(1), thresholdGb: +(c.policy.thresholdMb / 1024).toFixed(0),
        pct: Math.min(100, +((c.usedMb / c.policy.thresholdMb) * 100).toFixed(1)),
        state: c.state, notifiedLevels: JSON.parse(c.notifiedLevels || "[]"),
        lastEvaluatedAt: c.lastEvaluatedAt, fupState: c.subscription.fupState,
      })),
      events: events.map((e) => ({ id: e.id, type: e.type, detail: e.detail, at: e.createdAt })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "fup.write");
    const body = await req.json();
    if (!body.code || !body.name || !body.thresholdGb) throw new ApiError("VALIDATION", "code, name and thresholdGb are required");
    // Sweep round 3: the old truthiness checks let a negative threshold produce a
    // negative thresholdMb (instant FUP enforcement for everyone) and a
    // free-text postAction silently disabled enforcement in fup.ts (it matched
    // neither THROTTLE nor BLOCK). Both are validated now.
    const thresholdMb = Math.round(Number(body.thresholdGb) * 1024);
    if (!Number.isFinite(thresholdMb) || thresholdMb <= 0 || thresholdMb > 10 * 1024 * 1024) {
      throw new ApiError("VALIDATION", "thresholdGb must be a positive number up to 10240 GB");
    }
    let postSpeedKbps: number | null = null;
    if (body.postSpeedKbps !== undefined && body.postSpeedKbps !== null) {
      const sp = Number(body.postSpeedKbps);
      if (!Number.isFinite(sp) || sp <= 0 || sp > 10_000_000) throw new ApiError("VALIDATION", "postSpeedKbps must be a positive integer (bits per second)");
      postSpeedKbps = Math.round(sp);
    }
    const postAction = String(body.postAction ?? "THROTTLE").toUpperCase();
    if (!["THROTTLE", "BLOCK", "NONE"].includes(postAction)) {
      throw new ApiError("VALIDATION", "postAction must be THROTTLE, BLOCK or NONE");
    }
    const dup = await db.fUPPolicy.findUnique({ where: { code: String(body.code).toUpperCase() } });
    if (dup) throw new ApiError("CODE_TAKEN", "FUP policy code exists (FR-FUP-001 versioned policies)");
    const policy = await db.fUPPolicy.create({
      data: {
        code: String(body.code).toUpperCase(),
        name: String(body.name),
        measure: body.measure ?? "COMBINED",
        period: body.period ?? "MONTHLY",
        thresholdMb,
        postSpeedKbps,
        postAction,
        notifyThresholds: JSON.stringify(body.notifyThresholds ?? [50, 75, 90, 100]),
        applicableLocations: JSON.stringify(body.applicableLocations ?? []),
        applicableCategories: JSON.stringify(body.applicableCategories ?? []),
        shared: Boolean(body.shared),
        // FR-FUP-015/BR-035: explicit per-policy configuration for promotional usage
        promoDataCountsTowardFup: Boolean(body.promoDataCountsTowardFup),
      },
    });
    await audit({ actor: user, action: "FUP_POLICY_CREATE", entityType: "FUPPolicy", entityId: policy.id, after: { code: policy.code, thresholdMb: policy.thresholdMb } });
    return ok({ policy: { id: policy.id, code: policy.code } }, 201);
  });
}
