// GET/POST /api/vouchers — FR-VCH-001..014
// POST actions: GENERATE_BATCH | AGENT_PURCHASE | AGENT_SELL | REDEEM
import { NextRequest } from "next/server";
import { requirePermission, requireUser, assertPermission, handle, ok, ApiError, listPage } from "@/lib/api";
import { db } from "@/lib/db";
import { maskVoucherCode } from "@/lib/format";
import { generateBatch, agentPurchase, agentSellVoucher, redeemVoucher, VoucherError } from "@/lib/voucher";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const selfOnly = user.role === "AGENT";
    if (!selfOnly) assertPermission(user.role, "vouchers.read");
    const url = new URL(req.url);
    const status = url.searchParams.get("status");
    const batchId = url.searchParams.get("batchId");
    const agentId = url.searchParams.get("agentId");
    const q = url.searchParams.get("q")?.trim();
    const { page, pageSize, skip, take } = listPage(url.searchParams.get("page"), url.searchParams.get("pageSize"), 25, 100);

    const where: Record<string, unknown> = {};
    if (status && status !== "ALL") where.status = status;
    if (batchId) where.batchId = batchId;
    if (agentId) where.ownerAgentId = agentId;
    if (q) where.code = { contains: q };
    if (selfOnly) where.ownerAgentId = user.agentId ?? "none"; // FR-AGT-005 scoped inventory

    const [total, byStatus, batches, vouchers] = await Promise.all([
      db.voucher.count({ where }),
      db.voucher.groupBy({ by: ["status"], _count: true, ...(selfOnly ? { where } : {}) }),
      // BR-013: agents see only batches they own stock from — never central batch metadata
      selfOnly
        ? db.voucherBatch.findMany({
            where: { vouchers: { some: { ownerAgentId: user.agentId ?? "none" } } },
            include: { product: { select: { name: true, code: true } }, _count: { select: { vouchers: true } } },
            orderBy: { createdAt: "desc" },
          })
        : db.voucherBatch.findMany({
            include: { product: { select: { name: true, code: true } }, _count: { select: { vouchers: true } } },
            orderBy: { createdAt: "desc" },
          }),
      db.voucher.findMany({
        where,
        include: {
          product: { select: { name: true, code: true } },
          ownerAgent: { select: { businessName: true, code: true } },
          subscription: { select: { reference: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
    ]);
    // For agents, batch quantities must reflect only what they own (BR-013) —
    // central batch size and creator remain staff-only facts.
    let batchRows = batches.map((b) => ({
      id: b.id, batchCode: b.batchCode, product: b.product.name, productCode: b.product.code,
      quantity: b.quantity, generated: b._count.vouchers, createdBy: b.createdBy, createdAt: b.createdAt, note: b.note,
    }));
    if (selfOnly) {
      const owned = await db.voucher.groupBy({
        by: ["batchId"],
        _count: true,
        where: { ownerAgentId: user.agentId ?? "none" },
      });
      const ownedMap = new Map(owned.map((o) => [o.batchId, o._count]));
      batchRows = batchRows.map((b) => ({ ...b, quantity: ownedMap.get(b.id) ?? 0, generated: ownedMap.get(b.id) ?? 0, createdBy: "—" }));
    }
    return ok({
      total, page, pageSize,
      byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count])),
      batches: batchRows,
      // Security: codes leave the API masked (last 6 digits hidden) — the only
      // full-code reveal anywhere is the AGENT_SELL receipt below.
      vouchers: vouchers.map((v) => ({
        id: v.id, code: maskVoucherCode(v.code), status: v.status, product: v.product.name, productCode: v.product.code,
        agent: v.ownerAgent?.businessName, agentCode: v.ownerAgent?.code,
        wholesaleNaira: v.wholesaleCost / 100, retailNaira: v.retailPrice / 100,
        soldAt: v.soldAt, redeemedAt: v.redeemedAt, redeemedBy: v.subscription?.reference,
        expiresAt: v.expiresAt, createdAt: v.createdAt,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await req.json();
    const action = String(body.action ?? "");

    if (action === "GENERATE_BATCH") {
      const user = await requirePermission(req, "vouchers.generate");
      if (!body.productId || !body.quantity) throw new ApiError("VALIDATION", "productId and quantity are required");
      const result = await generateBatch({ productId: String(body.productId), quantity: Number(body.quantity), note: body.note, actor: user });
      // Masked even at generation time: full codes are never sent to any client —
      // they surface once, on the sale receipt, when the code is handed to a buyer.
      return ok({ batchId: result.batchId, batchCode: result.batchCode, codesPreview: result.codes.slice(0, 10).map(maskVoucherCode), generated: result.codes.length }, 201);
    }

    if (action === "AGENT_PURCHASE") {
      const user = await requireUser(req);
      if (user.role === "AGENT") {
        // Agents transact only for themselves (BR-016)
        if (String(body.agentId) !== user.agentId) throw new ApiError("FORBIDDEN", "Agents may only purchase for their own account", 403);
      } else {
        assertPermission(user.role, "agents.write");
      }
      if (!body.agentId || !body.productId || !body.quantity) throw new ApiError("VALIDATION", "agentId, productId and quantity are required");
      try {
        const result = await agentPurchase({ agentId: String(body.agentId), productId: String(body.productId), quantity: Number(body.quantity), actor: user });
        // Purchased codes arrive masked too — the agent's receipt confirms the
        // transfer; full codes are revealed per-sale on the retail receipt.
        // walletBalanceNaira: Stage 3 A1 prepaid rail — the purchase debited the
        // agent wallet inside the same transaction as the inventory transfer.
        return ok({ transferred: result.transferred, totalCostNaira: result.totalCost / 100, remainingLimitNaira: result.remainingLimit / 100, walletBalanceNaira: result.walletBalanceAfter / 100, codes: result.codes.map(maskVoucherCode) }, 201);
      } catch (err) {
        if (err instanceof VoucherError) throw new ApiError(err.code, err.message, err.status);
        throw err;
      }
    }

    if (action === "AGENT_SELL") {
      const user = await requireUser(req);
      if (user.role === "AGENT") {
        if (String(body.agentId) !== user.agentId) throw new ApiError("FORBIDDEN", "Agents may only record sales for their own account", 403);
        // Agent retail sales are intentionally anonymous at account level in v1.
        // Only privileged staff may bind a sold voucher to a customer account;
        // otherwise a caller could attach another person's account ID and make
        // that voucher unusable for its actual buyer at redemption.
        if (body.buyerAccountId) throw new ApiError("FORBIDDEN", "Agents cannot associate retail sales with customer accounts", 403);
      } else {
        assertPermission(user.role, "agents.write");
      }
      if (!body.agentId) throw new ApiError("VALIDATION", "agentId is required");
      // Stage 3 A2: optional agent-set retail price — server-enforced against the
      // product's min/maxRetailPrice bounds inside the commit transaction.
      let salePriceKobo: number | undefined;
      if (body.salePriceNaira !== undefined && body.salePriceNaira !== null && body.salePriceNaira !== "") {
        const n = Number(body.salePriceNaira);
        if (!Number.isFinite(n) || n <= 0) throw new ApiError("VALIDATION", "salePriceNaira must be a positive number");
        salePriceKobo = Math.round(n * 100);
      }
      try {
        const result = await agentSellVoucher({
          agentId: String(body.agentId),
          voucherId: body.voucherId ? String(body.voucherId) : undefined,
          voucherCode: body.voucherCode ? String(body.voucherCode) : undefined,
          productId: body.productId ? String(body.productId) : undefined,
          quantity: body.quantity ? Number(body.quantity) : 1,
          buyerAccountId: body.buyerAccountId ? String(body.buyerAccountId) : undefined,
          salePriceKobo,
          actor: user,
        });
        // This is the single full-code reveal point in the whole system (FR-VCH-009):
        // `items[].code` carries the complete codes so the receipt can be printed,
        // copied, emailed or shared on WhatsApp immediately after the sale.
        return ok({ ...result, totalRetailNaira: result.totalRetail / 100 }, 201);
      } catch (err) {
        if (err instanceof VoucherError) throw new ApiError(err.code, err.message, err.status);
        throw err;
      }
    }

    if (action === "REDEEM") {
      const user = await requirePermission(req, "vouchers.redeem");
      if (!body.code || !body.serviceId) throw new ApiError("VALIDATION", "code and serviceId are required");
      try {
        const result = await redeemVoucher({ code: String(body.code).trim().toUpperCase(), serviceId: String(body.serviceId), actor: user });
        return ok(result, 201);
      } catch (err) {
        if (err instanceof VoucherError) throw new ApiError(err.code, err.message, err.status);
        throw err;
      }
    }

    throw new ApiError("VALIDATION", `Unknown action '${action}'`);
  });
}
