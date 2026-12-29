// GET/POST/PATCH/DELETE /api/products — FR-PRD-001..010 (CRUD incl. pricing/profit edits)
import { NextRequest } from "next/server";
import { Prisma } from "@/lib/prisma-client";
import { requirePermission, requireUser, assertPermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { SOCIAL_CATEGORY, normalizeAppScopeInput, parseAppScope, validateSocialProduct } from "@/lib/social-bundles";

const CATEGORIES = ["FIXED_DATA", "UNLIMITED", "SPEED_RATED", "HYBRID", "TIME_BASED", "PROMOTIONAL", "COMPLIMENTARY", "SOCIAL"];
const BILLING_CYCLES = ["DAILY", "WEEKLY", "MONTHLY"];

type CommercialUpdate = {
  retailPrice?: number;
  wholesalePrice?: number | null;
  minRetailPrice?: number | null;
  maxRetailPrice?: number | null;
  downloadKbps?: number | null;
  uploadKbps?: number | null;
  dataAllowanceMb?: number | null;
  validityDays?: number | null;
  validityHours?: number | null;
  billingCycle?: string | null;
  rolloverEnabled?: boolean;
  rolloverMaxMb?: number | null;
};

// Shared commercial payload mapping — undefined = "leave unchanged" (PATCH), null = "clear".
function commercialPatch(body: Record<string, unknown>): CommercialUpdate {
  const data: Record<string, unknown> = {};
  const numOrUndefined = (v: unknown): number | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new ApiError("VALIDATION", "numeric fields must be valid numbers");
    return n;
  };
  const retail = numOrUndefined(body.retailNaira);
  if (retail !== undefined) {
    if (retail < 0) throw new ApiError("VALIDATION", "retail price cannot be negative");
    data.retailPrice = Math.round(retail * 100);
  }
  if (body.wholesaleNaira !== undefined) {
    if (body.wholesaleNaira === null || body.wholesaleNaira === "") data.wholesalePrice = null;
    else {
      const w = numOrUndefined(body.wholesaleNaira) ?? 0;
      if (w < 0) throw new ApiError("VALIDATION", "wholesale price cannot be negative");
      data.wholesalePrice = Math.round(w * 100);
    }
  }
  // Stage 3 A2: agent retail price bounds (review theme A decision 2). null =
  // clear the bound (agent free to price); set = floor/ceiling enforced at sale.
  if (body.minRetailNaira !== undefined) {
    if (body.minRetailNaira === null || body.minRetailNaira === "") data.minRetailPrice = null;
    else {
      const m = numOrUndefined(body.minRetailNaira) ?? 0;
      if (m < 0) throw new ApiError("VALIDATION", "retail floor cannot be negative");
      data.minRetailPrice = Math.round(m * 100);
    }
  }
  if (body.maxRetailNaira !== undefined) {
    if (body.maxRetailNaira === null || body.maxRetailNaira === "") data.maxRetailPrice = null;
    else {
      const m = numOrUndefined(body.maxRetailNaira) ?? 0;
      if (m <= 0) throw new ApiError("VALIDATION", "retail ceiling must be positive");
      data.maxRetailPrice = Math.round(m * 100);
    }
  }
  const dl = numOrUndefined(body.downloadKbps);
  if (dl !== undefined) data.downloadKbps = dl || null;
  const ul = numOrUndefined(body.uploadKbps);
  if (ul !== undefined) data.uploadKbps = ul || null;
  if (body.allowanceGb !== undefined) {
    if (body.allowanceGb === null || body.allowanceGb === "") data.dataAllowanceMb = null;
    else data.dataAllowanceMb = Math.round((numOrUndefined(body.allowanceGb) ?? 0) * 1024);
  }
  if (body.validityDays !== undefined) {
    if (body.validityDays === null || body.validityDays === "") data.validityDays = null;
    else {
      const d = numOrUndefined(body.validityDays) ?? 0;
      if (d <= 0) throw new ApiError("VALIDATION", "validity days must be positive");
      data.validityDays = d;
    }
  }
  if (body.validityHours !== undefined) {
    if (body.validityHours === null || body.validityHours === "") data.validityHours = null;
    else {
      const h = numOrUndefined(body.validityHours) ?? 0;
      if (h <= 0) throw new ApiError("VALIDATION", "validity hours must be positive");
      data.validityHours = h;
    }
  }
  // Data rollover terms: billing cycle (drives the grace unit — daily plans in hours,
  // weekly/monthly in days), the allow-rollover flag and the per-cycle bank cap.
  if (body.billingCycle !== undefined) {
    if (body.billingCycle === null || body.billingCycle === "") data.billingCycle = null;
    else {
      const bc = String(body.billingCycle);
      if (!BILLING_CYCLES.includes(bc)) throw new ApiError("VALIDATION", "billing cycle must be DAILY, WEEKLY or MONTHLY");
      data.billingCycle = bc;
    }
  }
  if (body.rolloverEnabled !== undefined) data.rolloverEnabled = Boolean(body.rolloverEnabled);
  if (body.rolloverMaxGb !== undefined) {
    if (body.rolloverMaxGb === null || body.rolloverMaxGb === "") data.rolloverMaxMb = null;
    else {
      const g = numOrUndefined(body.rolloverMaxGb) ?? 0;
      if (g < 0) throw new ApiError("VALIDATION", "rollover cap cannot be negative");
      data.rolloverMaxMb = Math.round(g * 1024);
    }
  }
  return data;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const isAgent = user.role === "AGENT";
    if (isAgent) await assertPermission(user.role, "agent.portal");
    else await assertPermission(user.role, "products.read");
    const url = new URL(req.url);
    const status = url.searchParams.get("status");
    const where: Record<string, unknown> = {};
    // Adversarial sweep: AGENT role previously received the FULL commercial
    // catalogue — inactive plans, wholesale prices/margins and internal counters
    // for products they never stocked. Agents only see ACTIVE plans projected to
    // retail fields (their real storefront data).
    if (isAgent) where.status = "ACTIVE";
    else if (status && status !== "ALL") where.status = status;
    const products = await db.product.findMany({
      where,
      include: { fupPolicy: { select: { code: true, name: true, thresholdMb: true, postSpeedKbps: true } }, _count: { select: { subscriptions: true, vouchers: true } } },
      orderBy: { retailPrice: "desc" },
    });
    return ok({
      products: products.map((p) => {
        if (isAgent) {
          return {
            id: p.id, code: p.code, name: p.name, category: p.category, description: p.description,
            retailNaira: p.retailPrice / 100, wholesaleNaira: null,
            // Stage 3 A2: the agent's pricing window for this product (null = unbounded)
            minRetailNaira: p.minRetailPrice != null ? p.minRetailPrice / 100 : null,
            maxRetailNaira: p.maxRetailPrice != null ? p.maxRetailPrice / 100 : null,
            validityDays: p.validityDays, validityHours: p.validityHours,
            billingCycle: p.billingCycle, rolloverEnabled: p.rolloverEnabled,
            rolloverMaxGb: p.rolloverMaxMb != null ? +(p.rolloverMaxMb / 1024).toFixed(1) : null,
            downloadKbps: p.downloadKbps, uploadKbps: p.uploadKbps,
            allowanceGb: p.dataAllowanceMb ? +(p.dataAllowanceMb / 1024).toFixed(1) : null,
            fup: p.fupPolicy, serviceCategories: JSON.parse(p.serviceCategories || "[]"),
            allowedLocations: JSON.parse(p.allowedLocations || "[]"),
            status: p.status, version: p.currentVersion, terms: p.terms,
            effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo,
            activeSubs: 0, vouchersIssued: 0,
          };
        }
        return {
          id: p.id, code: p.code, name: p.name, category: p.category, description: p.description,
          retailNaira: p.retailPrice / 100, wholesaleNaira: p.wholesalePrice ? p.wholesalePrice / 100 : null,
          minRetailNaira: p.minRetailPrice != null ? p.minRetailPrice / 100 : null,
          maxRetailNaira: p.maxRetailPrice != null ? p.maxRetailPrice / 100 : null,
          validityDays: p.validityDays, validityHours: p.validityHours,
          billingCycle: p.billingCycle, rolloverEnabled: p.rolloverEnabled,
          rolloverMaxGb: p.rolloverMaxMb != null ? +(p.rolloverMaxMb / 1024).toFixed(1) : null,
          downloadKbps: p.downloadKbps, uploadKbps: p.uploadKbps,
          allowanceGb: p.dataAllowanceMb ? +(p.dataAllowanceMb / 1024).toFixed(1) : null,
          fup: p.fupPolicy, serviceCategories: JSON.parse(p.serviceCategories || "[]"),
          allowedLocations: JSON.parse(p.allowedLocations || "[]"),
          appScope: parseAppScope(p.appScopeJson),
          status: p.status, version: p.currentVersion, terms: p.terms,
          effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo,
          activeSubs: p._count.subscriptions, vouchersIssued: p._count.vouchers,
        };
      }),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "products.write");
    const body = await req.json();
    if (!body.code || !body.name) throw new ApiError("VALIDATION", "code and name are required");
    if (body.category && !CATEGORIES.includes(String(body.category))) throw new ApiError("VALIDATION", "unknown product category");
    const dup = await db.product.findUnique({ where: { code: String(body.code) } });
    if (dup) throw new ApiError("CODE_TAKEN", "Product code already exists (FR-PRD-002)");
    // SOCIAL bundles are app-scoped hotspot-customer plans (FR-PRD-SOCIAL):
    // the scope must be a known app subset, only legal on SOCIAL, and the
    // customer restriction must be exactly HOTSPOT — cross-field rules live in
    // the shared validator so the editor cannot create an unsellable shape.
    const createCategory = String(body.category ?? "FIXED_DATA");
    const createScope = (() => { try { return normalizeAppScopeInput(body.appScope); } catch (e) { throw new ApiError("VALIDATION", e instanceof Error ? e.message : "invalid appScope"); } })();
    const createServiceCategories = Array.isArray(body.serviceCategories) ? body.serviceCategories.map(String) : [];
    const socialError = validateSocialProduct({ category: createCategory, appScope: createScope, serviceCategories: createServiceCategories });
    if (socialError) throw new ApiError("VALIDATION", socialError);
    const commercial = commercialPatch({ retailNaira: body.retailNaira ?? 0, wholesaleNaira: body.wholesaleNaira ?? undefined, validityDays: body.validityDays ?? undefined, validityHours: body.validityHours ?? undefined, downloadKbps: body.downloadKbps ?? undefined, uploadKbps: body.uploadKbps ?? undefined, allowanceGb: body.allowanceGb ?? undefined, billingCycle: body.billingCycle ?? undefined, rolloverEnabled: body.rolloverEnabled ?? undefined, rolloverMaxGb: body.rolloverMaxGb ?? undefined });
    const product = await db.product.create({
      data: {
        code: String(body.code).toUpperCase(),
        name: String(body.name),
        category: body.category ?? "FIXED_DATA",
        description: body.description ?? null,
        retailPrice: commercial.retailPrice ?? 0,
        wholesalePrice: commercial.wholesalePrice ?? null,
        minRetailPrice: commercial.minRetailPrice ?? null,
        maxRetailPrice: commercial.maxRetailPrice ?? null,
        validityDays: commercial.validityDays ?? null,
        validityHours: commercial.validityHours ?? null,
        billingCycle: commercial.billingCycle ?? null,
        rolloverEnabled: commercial.rolloverEnabled ?? false,
        rolloverMaxMb: commercial.rolloverMaxMb ?? null,
        downloadKbps: commercial.downloadKbps ?? null,
        uploadKbps: commercial.uploadKbps ?? null,
        dataAllowanceMb: commercial.dataAllowanceMb ?? null,
        fupPolicyId: body.fupPolicyId ?? null,
        serviceCategories: JSON.stringify(createServiceCategories),
        allowedLocations: JSON.stringify(body.allowedLocations ?? []),
        appScopeJson: createScope.length ? JSON.stringify(createScope) : null,
        terms: body.terms ?? null,
      },
    });
    await db.productVersion.create({
      data: { productId: product.id, version: 1, snapshot: JSON.stringify({ price: product.retailPrice, wholesale: product.wholesalePrice, dl: product.downloadKbps, ul: product.uploadKbps, allowance: product.dataAllowanceMb, validityDays: product.validityDays }) },
    });
    await audit({ actor: user, action: "PRODUCT_CREATE", entityType: "Product", entityId: product.id, after: { code: product.code, retail: product.retailPrice } });
    return ok({ product: { id: product.id, code: product.code } }, 201);
  });
}

// PATCH /api/products — update plan pricing (retail/wholesale = channel profit), speeds,
// validity, allowance, FUP binding, terms and status. Material commercial changes bump the
// plan version with a new terms snapshot (FR-PRD-007). Code is immutable after creation.
export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "products.write");
    const body = await req.json();
    if (!body.id) throw new ApiError("VALIDATION", "product id is required");
    const existing = await db.product.findUnique({ where: { id: String(body.id) } });
    if (!existing) throw new ApiError("NOT_FOUND", "Product not found", 404);
    if (body.category !== undefined && !CATEGORIES.includes(String(body.category))) throw new ApiError("VALIDATION", "unknown product category");
    if (body.status !== undefined && !["ACTIVE", "INACTIVE"].includes(String(body.status))) throw new ApiError("VALIDATION", "status must be ACTIVE or INACTIVE");
    // SOCIAL bundle cross-field validation on PATCH — the effective shape is
    // the merge of the body onto the stored row, so a partial update cannot
    // silently produce an illegal combination (e.g. category -> SOCIAL with
    // no scope, or an appScope left behind after a category change away).
    const patchCategory = body.category !== undefined ? String(body.category) : existing.category;
    const patchServiceCategories = body.serviceCategories !== undefined ? (Array.isArray(body.serviceCategories) ? body.serviceCategories.map(String) : []) : (JSON.parse(existing.serviceCategories || "[]") as string[]);
    const patchScope = (() => {
      try { return body.appScope !== undefined ? normalizeAppScopeInput(body.appScope) : parseAppScope(existing.appScopeJson); }
      catch (e) { throw new ApiError("VALIDATION", e instanceof Error ? e.message : "invalid appScope"); }
    })();
    const patchSocialError = validateSocialProduct({ category: patchCategory, appScope: patchScope, serviceCategories: patchServiceCategories });
    if (patchSocialError) throw new ApiError("VALIDATION", patchSocialError);

    const commercial = commercialPatch(body);
    const data: Prisma.ProductUncheckedUpdateInput = { ...commercial };
    if (body.name !== undefined) {
      if (!String(body.name).trim()) throw new ApiError("VALIDATION", "name cannot be empty");
      data.name = String(body.name);
    }
    if (body.category !== undefined) data.category = String(body.category);
    if (body.description !== undefined) data.description = body.description ?? null;
    if (body.terms !== undefined) data.terms = body.terms ?? null;
    if (body.fupPolicyId !== undefined) data.fupPolicyId = body.fupPolicyId || null;
    if (body.serviceCategories !== undefined) data.serviceCategories = JSON.stringify(body.serviceCategories ?? []);
    if (body.allowedLocations !== undefined) data.allowedLocations = JSON.stringify(body.allowedLocations ?? []);
    if (body.appScope !== undefined) data.appScopeJson = patchScope.length ? JSON.stringify(patchScope) : null;
    else if (body.category !== undefined && patchCategory !== SOCIAL_CATEGORY) data.appScopeJson = null; // leaving SOCIAL clears the scope
    if (body.status !== undefined) data.status = String(body.status);

    // FR-PRD-007: versioned commercial terms — bump on material change only
    const existingRec = existing as unknown as Record<string, unknown>;
    const materialKeys = ["retailPrice", "wholesalePrice", "minRetailPrice", "maxRetailPrice", "downloadKbps", "uploadKbps", "dataAllowanceMb", "validityDays", "validityHours", "billingCycle", "rolloverEnabled", "rolloverMaxMb", "appScopeJson"] as const;
    // Sanity: floor cannot exceed ceiling when both land in the same update
    if (commercial.minRetailPrice != null && commercial.maxRetailPrice != null && commercial.minRetailPrice > commercial.maxRetailPrice) {
      throw new ApiError("VALIDATION", "retail floor cannot exceed the retail ceiling");
    }
    const materialChange =
      materialKeys.some((k) => k in commercial && commercial[k] !== existingRec[k]) ||
      // appScope lands in `data`, not `commercial` — a scope change is just as
      // material (it changes what the bundle actually serves) and bumps too.
      (data.appScopeJson !== undefined && data.appScopeJson !== existing.appScopeJson);
    if (materialChange) {
      data.currentVersion = existing.currentVersion + 1;
    }

    const product = await db.product.update({ where: { id: existing.id }, data });
    if (materialChange) {
      await db.productVersion.create({
        data: { productId: product.id, version: product.currentVersion, snapshot: JSON.stringify({ price: product.retailPrice, wholesale: product.wholesalePrice, dl: product.downloadKbps, ul: product.uploadKbps, allowance: product.dataAllowanceMb, validityDays: product.validityDays, apps: parseAppScope(product.appScopeJson) }) },
      });
    }
    await audit({
      actor: user, action: "PRODUCT_UPDATE", entityType: "Product", entityId: product.id,
      before: { code: existing.code, retail: existing.retailPrice, wholesale: existing.wholesalePrice, status: existing.status, version: existing.currentVersion },
      after: { code: product.code, retail: product.retailPrice, wholesale: product.wholesalePrice, status: product.status, version: product.currentVersion, appScope: parseAppScope(product.appScopeJson) },
    });
    return ok({ product: { id: product.id, code: product.code, version: product.currentVersion, versionBumped: materialChange } });
  });
}

// DELETE /api/products?id= — hard delete only when the plan is unused;
// otherwise retire it (status INACTIVE) so history/subscriptions stay intact.
export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "products.write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) throw new ApiError("VALIDATION", "product id is required");
    const product = await db.product.findUnique({
      where: { id },
      include: { _count: { select: { subscriptions: true, vouchers: true, batches: true } } },
    });
    if (!product) throw new ApiError("NOT_FOUND", "Product not found", 404);
    const inUse = product._count.subscriptions > 0 || product._count.vouchers > 0 || product._count.batches > 0;
    if (inUse) {
      const retired = await db.product.update({ where: { id: product.id }, data: { status: "INACTIVE" } });
      await audit({ actor: user, action: "PRODUCT_RETIRE", entityType: "Product", entityId: product.id, after: { code: product.code, status: retired.status, reason: "in use by subscriptions/vouchers" } });
      return ok({ retired: true, deleted: false, product: { id: product.id, code: product.code, status: retired.status } });
    }
    await db.productVersion.deleteMany({ where: { productId: product.id } });
    await db.product.delete({ where: { id: product.id } });
    await audit({ actor: user, action: "PRODUCT_DELETE", entityType: "Product", entityId: product.id, before: { code: product.code, retail: product.retailPrice } });
    return ok({ retired: false, deleted: true, product: { id: product.id, code: product.code } });
  });
}
