// GET/POST /api/agents — FR-AGT-001..008 + Stage 3 A1 agent prepaid wallet
import { NextRequest } from "next/server";
import { requirePermission, requireUser, assertPermission, handle, ok, ApiError, money2dp } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { creditWallet } from "@/lib/wallet";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    // FR-AGT-005/BR-016: agents may only view their own agent record
    const selfOnly = user.role === "AGENT";
    if (selfOnly) await assertPermission(user.role, "agent.portal");
    else await assertPermission(user.role, "agents.read");
    const agents = await db.agent.findMany({
      where: selfOnly ? { id: user.agentId ?? "none" } : undefined,
      include: {
        inventory: { include: { product: { select: { name: true, code: true } } } },
        users: { select: { email: true, name: true } },
        wallet: true,
        _count: { select: { vouchers: true } },
      },
      orderBy: { code: "asc" },
    });
    // Stage 3 A1: recent prepaid-wallet activity for the portal wallet card and
    // the console agents view (append-only ledger — funding and stock debits).
    const ledgerRows = agents.length
      ? await db.walletLedger.findMany({
          where: { walletId: { in: agents.map((a) => a.wallet?.id).filter((x): x is string => !!x) } },
          orderBy: { createdAt: "desc" },
          take: 8 * agents.length,
        })
      : [];
    // Live stock/sold counts come from the vouchers the agent actually owns
    // (BR-013 traceability) so the dashboard always reconciles with the code list.
    // AgentInventory rows remain the FR-VCH-008 wholesale cost snapshot ledger.
    const agentIds = agents.map((a) => a.id);
    const live = agentIds.length
      ? await db.voucher.groupBy({
          by: ["ownerAgentId", "productId", "status"],
          _count: true,
          where: { ownerAgentId: { in: agentIds }, status: { in: ["PURCHASED", "SOLD", "REDEEMED"] } },
        })
      : [];
    const liveMap = new Map<string, { inStock: number; sold: number }>();
    for (const g of live) {
      const key = `${g.ownerAgentId}:${g.productId}`;
      const cur = liveMap.get(key) ?? { inStock: 0, sold: 0 };
      if (g.status === "PURCHASED") cur.inStock += g._count;
      else cur.sold += g._count; // SOLD + REDEEMED both left stock via retail sale
      liveMap.set(key, cur);
    }
    return ok({
      agents: agents.map((a) => {
        const liveProducts = new Set(
          live.filter((g) => g.ownerAgentId === a.id).map((g) => g.productId),
        );
        // Snapshot rows first (FR-VCH-008), then any live-owned product lacking a row
        const missing = [...liveProducts].filter((pid) => !a.inventory.some((i) => i.productId === pid));
        const inventory = a.inventory.map((i) => {
          const l = liveMap.get(`${a.id}:${i.productId}`) ?? { inStock: 0, sold: 0 };
          return {
            product: i.product.name,
            productCode: i.product.code,
            quantity: l.inStock, // live count of codes actually in stock
            sold: l.sold, // live count of codes sold (incl. redeemed after sale)
            costNaira: i.wholesaleCostSnapshot / 100,
          };
        });
        for (const pid of missing) {
          const l = liveMap.get(`${a.id}:${pid}`) ?? { inStock: 0, sold: 0 };
          inventory.push({ product: `Product ${pid.slice(0, 8)}`, productCode: pid, quantity: l.inStock, sold: l.sold, costNaira: 0 });
        }
        return {
          id: a.id, code: a.code, businessName: a.businessName, contactName: a.contactName,
          phone: a.phone, email: a.email, region: a.region, status: a.status,
          commissionRate: a.commissionRate, purchaseLimitNaira: a.purchaseLimitKobo / 100,
          monthlySpendNaira: a.monthlySpendKobo / 100,
          // Stage 3 A1 prepaid balance (review theme A decision 1)
          wallet: a.wallet ? {
            balanceNaira: a.wallet.balance / 100,
            totalFundedNaira: a.wallet.totalFunded / 100,
            totalSpentNaira: a.wallet.totalSpent / 100,
            recentLedger: ledgerRows
              .filter((l) => l.walletId === a.wallet!.id)
              .slice(0, 8)
              .map((l) => ({ reference: l.reference, direction: l.direction, type: l.type, amountNaira: (l.direction === "CREDIT" ? l.amount : -l.amount) / 100, balanceAfterNaira: l.balanceAfter / 100, note: l.note, createdAt: l.createdAt })),
          } : null,
          inventory,
          voucherCount: a._count.vouchers, portalUsers: a.users.map((u) => u.email),
          joinedAt: a.joinedAt,
        };
      }),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await req.json();

    // Stage 3 A1: record agent wallet funding (bank transfer / provider top-up).
    // Staff action (agents.write); the credit lands on the append-only ledger as
    // AGENT_FUNDING with a duplicate-reference guard — no credit terms in v1.
    if (body.action === "FUND_AGENT_WALLET") {
      const user = await requirePermission(req, "agents.write");
      const agent = await db.agent.findUnique({ where: { id: String(body.agentId ?? "") } });
      if (!agent) throw new ApiError("NOT_FOUND", "Agent not found", 404);
      // money2dp (parity with the payout guard): the old Math.round(Number*100)
      // silently accepted 3-decimal input as a DIFFERENT amount than typed
      // (100.999 → ₦100.99); money-in deserves the same integer-kobo discipline.
      const amount = money2dp(body.amountNaira);
      if (amount === null) {
        throw new ApiError(
          "VALIDATION",
          "Amount must be positive, have at most 2 decimal places, and fit the wallet storage limit",
        );
      }
      // Upsert (not findUnique→create): two concurrent fundings against a
      // wallet-less agent both created a wallet and one died on the unique
      // agentId with a 500.
      const wallet = await db.wallet.upsert({ where: { agentId: agent.id }, create: { agentId: agent.id }, update: {} });
      const refInput = body.reference ? String(body.reference).trim().slice(0, 64) : "";
      const reference = refInput || `AGF-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      try {
        const credited = await creditWallet({
          walletId: wallet.id, amount, type: "AGENT_FUNDING", reference,
          note: body.note ? String(body.note).slice(0, 200) : `Agent wallet funding — ${agent.code}`,
          actor: user,
        });
        await audit({ actor: user, action: "AGENT_WALLET_FUND", entityType: "Agent", entityId: agent.id, after: { reference, amountNaira: amount / 100, balanceAfterNaira: credited.balanceAfter / 100 } });
        return ok({ reference, balanceAfterNaira: credited.balanceAfter / 100 }, 201);
      } catch (err) {
        if ((err as { code?: string })?.code === "DUPLICATE_REFERENCE") {
          throw new ApiError("DUPLICATE_REFERENCE", `Funding reference ${reference} was already recorded (append-only ledger)`);
        }
        throw err;
      }
    }

    const user = await requirePermission(req, "agents.write");
    if (!body.businessName || !body.contactName || !body.phone) {
      throw new ApiError("VALIDATION", "businessName, contactName and phone are required");
    }
    // Numeric clamps (adversarial sweep): commissionRate 999 or negative flowed
    // straight into payout math; NaN purchase limits 500'd. commissionRate is a
    // fraction (0..1); purchase limit capped at ₦50,000,000.
    const commissionRate = body.commissionRate === undefined ? 0.1 : Number(body.commissionRate);
    if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 1) {
      throw new ApiError("VALIDATION", "commissionRate must be between 0 and 1 (e.g. 0.1 = 10%)");
    }
    const purchaseLimitNaira = body.purchaseLimitNaira === undefined ? 5_000_000 : Number(body.purchaseLimitNaira);
    if (!Number.isFinite(purchaseLimitNaira) || purchaseLimitNaira <= 0 || purchaseLimitNaira > 50_000_000) {
      throw new ApiError("VALIDATION", "purchaseLimitNaira must be between ₦1 and ₦50,000,000");
    }
    // Agent code serial: re-derive from the database on collision. Two
    // concurrent onboards used to read the same count() and one died on the
    // unique code with a raw P2002 500 (§30 reference-race class).
    let agent: { id: string; code: string; status: string; businessName: string } | null = null;
    for (let attempt = 0; attempt < 3 && !agent; attempt++) {
      const seq = await db.agent.count() + 1;
      try {
        agent = await db.$transaction(async (tx) => {
          const a = await tx.agent.create({
            data: {
              code: `AG-${String(seq).padStart(3, "0")}`,
              businessName: String(body.businessName).slice(0, 120),
              contactName: String(body.contactName).slice(0, 120),
              phone: String(body.phone).slice(0, 30),
              email: body.email ? String(body.email).slice(0, 200) : null,
              region: body.region ? String(body.region).slice(0, 80) : "",
              status: "PENDING", // FR-AGT-003 starts pending until approved
              commissionRate,
              purchaseLimitKobo: Math.round(purchaseLimitNaira * 100),
            },
          });
          // Stage 3 A1: every agent gets a prepaid wallet at onboarding (zero
          // balance until the first recorded funding — purchases debit it).
          await tx.wallet.create({ data: { agentId: a.id } });
          return a;
        });
      } catch (err) {
        if ((err as { code?: string })?.code !== "P2002") throw err;
        // Another writer took the serial — re-read the count and retry.
      }
    }
    if (!agent) throw new ApiError("CONFLICT", "Agent code could not be allocated after retries — try again", 409);
    await audit({ actor: user, action: "AGENT_ONBOARD", entityType: "Agent", entityId: agent.id, after: { code: agent.code, name: agent.businessName } });
    return ok({ agent: { id: agent.id, code: agent.code, status: agent.status } }, 201);
  });
}
