// GET /api/dashboard — role-appropriate summaries (UI/UX §4.3)
// Adversarial hardening: previously any authenticated user (incl. AGENT, AUDITOR,
// SUPPORT_AGENT) received org-wide finance/network aggregates. Now the endpoint
// enforces dashboard.view at the door and filters each section by its permission.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { permissionCodesForRole } from "@/lib/role-authorization";
import { modulesForPermissions } from "@/lib/rbac";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "dashboard.view");
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const d30 = new Date(Date.now() - 30 * 864e5);
    const role = user.role;
    // SUPER_ADMIN is the immutable break-glass role. Its dashboard access
    // must not depend on the permission catalogue having been provisioned yet:
    // requirePermission already treats this role as an unconditional allow.
    const grants = new Set(role === "SUPER_ADMIN"
      ? ["*", ...await permissionCodesForRole(role)]
      : await permissionCodesForRole(role));
    const can = (p: string) => grants.has("*") || grants.has(p);
    const mods = modulesForPermissions([...grants]);
    const canFinance = can("finance.read");
    const canNetwork = can("network.read");
    const canCustomers = can("customers.read");
    const canMarketing = can("promotions.read");
    const canFup = can("fup.write");
    const canAgents = can("agents.read");
    const canSubs = can("subscriptions.read");
    const canSupport = can("support.read");

    // Dashboard access is not an implicit grant to every KPI. Keep each
    // aggregate behind the same persisted permission that protects its detail.
    const [totalCustomers, activeServices, activeSubs, newCustomers30, expiringSoon] = await Promise.all([
      canCustomers ? db.customer.count() : Promise.resolve(null),
      canCustomers ? db.service.count({ where: { status: "ACTIVE" } }) : Promise.resolve(null),
      canSubs ? db.subscription.count({ where: { status: "ACTIVE" } }) : Promise.resolve(null),
      canCustomers ? db.customer.count({ where: { createdAt: { gte: d30 } } }) : Promise.resolve(null),
      canSubs ? db.subscription.count({ where: { status: "ACTIVE", expiryTime: { lte: new Date(Date.now() + 3 * 864e5) } } }) : Promise.resolve(null),
    ]);

    const revenueLedger = canFinance
      ? await db.walletLedger.aggregate({
          where: { direction: "DEBIT", type: { in: ["PURCHASE", "RENEWAL"] }, createdAt: { gte: monthStart } },
          _sum: { amount: true },
        })
      : null;
    const agentSales = canAgents
      ? await db.agentInventory.aggregate({ _sum: { quantitySold: true, quantity: true } })
      : null;

    const walletAgg = canFinance ? await db.wallet.aggregate({ _sum: { balance: true, totalFunded: true } }) : null;
    const ledgerFundedMonth = canFinance
      ? await db.walletLedger.aggregate({
          where: { direction: "CREDIT", type: "FUNDING", createdAt: { gte: monthStart } },
          _sum: { amount: true },
        })
      : null;
    const payStats = canFinance ? await db.payment.groupBy({ by: ["status"], _count: true, _sum: { amount: true } }) : [];

    const [activeSessions, nasDevices, subsByStatus, enforcement] = canNetwork
      ? await Promise.all([
          db.radiusSession.count({ where: { status: "ACTIVE" } }),
          db.nASDevice.findMany({ select: { code: true, status: true, site: true, vendor: true, lastSeenAt: true } }),
          db.subscription.groupBy({ by: ["status"], _count: true }),
          db.enforcementLog.groupBy({ by: ["status"], _count: true }),
        ])
      : [[], [], [], []];

    const [activePromos, promoAllocs] = canMarketing
      ? await Promise.all([
          db.promotion.count({ where: { status: "ACTIVE" } }),
          db.promotionalEntitlement.groupBy({ by: ["status"], _count: true }),
        ])
      : [null, []];
    const fupRestricted = canFup
      ? await db.subscription.count({ where: { fupState: "RESTRICTED" } })
      : null;

    const recentEvents = canSubs
      ? await db.subscriptionEvent.findMany({
          orderBy: { createdAt: "desc" }, take: 8,
          include: { subscription: { include: { product: true, account: { include: { customer: true } } } } },
        })
      : [];
    const recentTickets = canSupport
      ? await db.supportTicket.findMany({
          where: { status: { in: ["OPEN", "IN_PROGRESS", "ESCALATED"] } },
          orderBy: { createdAt: "desc" }, take: 5,
          include: { account: { include: { customer: true } } },
        })
      : [];
    const expiringList = canSubs
      ? await db.subscription.findMany({
          where: { status: "ACTIVE", expiryTime: { lte: new Date(Date.now() + 7 * 864e5) } },
          orderBy: { expiryTime: "asc" }, take: 6,
          include: { product: true, account: { include: { customer: true } } },
        })
      : [];

    // 7-day usage trend from accounting records (network-scoped)
    const usageTrend = canNetwork ? await buildUsageTrend() : [];

    const payBy = Object.fromEntries(payStats.map((s) => [s.status, { count: s._count, amount: s._sum.amount ?? 0 }]));

    return ok({
      role,
      modules: mods,
      management: {
        totalCustomers, activeServices, activeSubs, newCustomers30, expiringSoon,
        revenueMonthNaira: revenueLedger ? (revenueLedger._sum.amount ?? 0) / 100 : null,
        agentSales: agentSales?._sum ?? null,
      },
      finance: walletAgg && ledgerFundedMonth ? {
        walletLiabilitiesNaira: (walletAgg._sum.balance ?? 0) / 100,
        fundedMonthNaira: (ledgerFundedMonth._sum.amount ?? 0) / 100,
        payments: payBy,
        revenueMonthNaira: (revenueLedger?._sum.amount ?? 0) / 100,
        refundsNaira: (payBy["REFUNDED"]?.amount ?? 0) / 100,
        agentSales: agentSales?._sum ?? { quantitySold: null, quantity: null },
      } : undefined,
      network: canNetwork ? {
        activeSessions, nasDevices, enforcement, usageTrend,
      } : undefined,
      fup: canFup ? { restrictedSubscriptions: fupRestricted } : undefined,
      marketing: canMarketing && activePromos !== null ? {
        activePromos, allocations: Object.fromEntries(promoAllocs.map((s) => [s.status, s._count])),
      } : undefined,
      recentEvents: recentEvents.map((e) => ({
        id: e.id, event: e.event, at: e.createdAt,
        subscription: e.subscription?.reference, product: e.subscription?.product?.name,
        customer: e.subscription?.account?.customer?.name, note: e.note, actor: e.actor,
      })),
      recentTickets: recentTickets.map((t) => ({ id: t.id, reference: t.reference, subject: t.subject, priority: t.priority, status: t.status, customer: t.account?.customer?.name, at: t.createdAt })),
      expiringList: expiringList.map((s) => ({
        id: s.id, reference: s.reference, product: s.product.name, customer: s.account.customer.name,
        expiry: s.expiryTime, autoRenew: s.autoRenew, priceNaira: s.priceAtPurchase / 100,
      })),
    });
  });
}

async function buildUsageTrend(): Promise<{ day: string; gb: number }[]> {
  const d7 = new Date(Date.now() - 7 * 864e5);
  const accounting = await db.radiusAccounting.findMany({
    where: { reportedAt: { gte: d7 } },
    select: { inputOctetsMb: true, outputOctetsMb: true, reportedAt: true },
  });
  const usageByDay: Record<string, number> = {};
  for (const a of accounting) {
    const key = a.reportedAt.toISOString().slice(0, 10);
    usageByDay[key] = (usageByDay[key] ?? 0) + a.inputOctetsMb + a.outputOctetsMb;
  }
  return Object.entries(usageByDay).map(([day, mb]) => ({ day, gb: Math.round(mb / 1024) })).sort((a, b) => a.day.localeCompare(b.day));
}
