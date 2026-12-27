// Shared helpers for the Heedfx ISP load & resilience scenarios (L1-L5) — lab scale.
// Scenarios implement Table 9 of the Production Readiness & Go-Live Plan
// (HFX-ISP-OPS-001 §5) against the live dev stack. Fixtures use load-<ts>
// identities and are removed after each scenario; wallet/net-money drift must be zero.
import { PrismaClient } from "../../../src/lib/prisma-client";

export const db = new PrismaClient();
export const TS = Date.now().toString(36);
export const BASE = "http://127.0.0.1:3000";
export const RADIUS_SECRET = process.env.RADIUS_REST_SECRET?.trim() ?? "";
if (RADIUS_SECRET.length < 32) throw new Error("RADIUS_REST_SECRET must be supplied by the protected environment; no lab default is embedded.");
const GIGA = 4294967296;

let pass = 0, fail = 0;
export function check(name: string, ok: boolean, evidence: string) {
  if (ok) { pass++; console.log(`PASS  ${name} — ${evidence}`); }
  else { fail++; console.log(`FAIL  ${name} — ${evidence}`); }
}
export function summary(scenario: string) {
  console.log(`\n${scenario}: ${pass} PASS / ${fail} FAIL`);
  if (fail > 0) process.exitCode = 1;
}
export const mb = (bytes: number) => bytes / 1048576;
export const giwBytes = (gigawords: number, octets: number) => gigawords * GIGA + octets;

// ---------------------------------------------------------------- latency stats
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
export function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  return {
    n: values.length,
    mean,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? 0,
    first100Mean: values.slice(0, 100).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(100, values.length)),
    last100Mean: values.slice(-100).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(100, values.length)),
  };
}
export const fmtStats = (s: ReturnType<typeof stats>) =>
  `n=${s.n} mean=${s.mean.toFixed(1)}ms p50=${s.p50.toFixed(1)}ms p95=${s.p95.toFixed(1)}ms p99=${s.p99.toFixed(1)}ms max=${s.max.toFixed(1)}ms`;

// ---------------------------------------------------------------- radius HTTP helpers
export async function radiusAuthorize(body: Record<string, unknown>) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/api/aaa/radius/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-RADIUS-SECRET": RADIUS_SECRET },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ms: performance.now() - t0, json };
}
export async function radiusAccounting(body: Record<string, unknown>) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/api/aaa/radius/accounting`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-RADIUS-SECRET": RADIUS_SECRET },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ms: performance.now() - t0, json };
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fixtures
export async function firstAccount() {
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  if (!acct?.wallet) throw new Error("no customer account/wallet fixture in DB");
  return acct;
}

export async function createPolicyProduct(tag: string, opts?: { thresholdMb?: number }) {
  const policy = await db.fUPPolicy.create({
    data: {
      code: `FUP-L-${tag}`, name: `Load policy ${tag}`, measure: "DOWNLOAD", period: "MONTHLY",
      thresholdMb: opts?.thresholdMb ?? 10000, postSpeedKbps: 2048, postAction: "THROTTLE",
      notifyThresholds: "[50,75,90,100]", shared: false,
    },
  });
  const product = await db.product.create({
    data: {
      code: `PRD-L-${tag}`, name: `Load plan ${tag}`, category: "FIXED_DATA", status: "ACTIVE",
      retailPrice: 50000, wholesalePrice: null, dataAllowanceMb: null, downloadKbps: 20480, uploadKbps: 10240,
      validityDays: 30, fupPolicyId: policy.id,
    },
  });
  return { policy, product };
}

export type LoadSub = { serviceId: string; subscriptionId: string };
export async function createSubs(opts: {
  tag: string; count: number; accountId: string; productId: string; policyId?: string;
  usageOf?: (i: number) => number;
}): Promise<LoadSub[]> {
  const out: LoadSub[] = [];
  const now = new Date();
  const expiry = new Date(now.getTime() + 30 * 24 * 3600 * 1000);
  for (let i = 0; i < opts.count; i++) {
    const used = opts.usageOf ? opts.usageOf(i) : 0;
    const svc = await db.service.create({
      data: {
        code: `HFX-S-L${opts.tag}-${i}`, name: `Load service ${opts.tag}-${i}`, type: "PPPOE",
        status: "ACTIVE", customerAccountId: opts.accountId, locationText: "Load bench",
        networkIdentity: `l${opts.tag}-${i}.load`,
      } as any,
    });
    const sub = await db.subscription.create({
      data: {
        reference: `HFX-SUB-L${opts.tag}-${i}`, customerAccountId: opts.accountId, serviceId: svc.id,
        productId: opts.productId, status: "ACTIVE", source: "ADMIN_GRANT",
        purchaseTime: now, activationTime: now, expiryTime: expiry,
        dataAllowanceMb: null, dataUsedMb: used, downloadUsedMb: used, uploadUsedMb: 0,
        fupPolicyId: opts.policyId ?? null, fupState: opts.policyId ? "NORMAL" : "NOT_APPLICABLE",
        priceAtPurchase: 50000,
      },
    });
    out.push({ serviceId: svc.id, subscriptionId: sub.id });
  }
  return out;
}

/** Remove scenario fixtures in FK order. Ledger + audit rows are append-only by design and stay. */
export async function cleanup(opts: {
  subIds: string[];
  serviceIds?: string[];
  productIds?: string[];
  policyIds?: string[];
  sessionKeyPrefixes?: string[];
  paymentIds?: string[];
  notificationRelatedIds?: string[];
}) {
  const { subIds, serviceIds, productIds, policyIds, sessionKeyPrefixes, paymentIds, notificationRelatedIds } = opts;
  if (sessionKeyPrefixes?.length) {
    const sessions = await db.radiusSession.findMany({ where: { OR: sessionKeyPrefixes.map((p) => ({ sessionKey: { startsWith: p } })) }, select: { id: true } });
    if (sessions.length) {
      await db.radiusAccounting.deleteMany({ where: { sessionId: { in: sessions.map((s) => s.id) } } });
      await db.radiusSession.deleteMany({ where: { id: { in: sessions.map((s) => s.id) } } });
    }
  }
  if (subIds.length) {
    await db.fupEvent.deleteMany({ where: { subscriptionId: { in: subIds } } });
    await db.fUPCounter.deleteMany({ where: { subscriptionId: { in: subIds } } });
    await db.enforcementLog.deleteMany({ where: { subscriptionId: { in: subIds } } });
    await db.subscription.deleteMany({ where: { id: { in: subIds } } });
  }
  if (notificationRelatedIds?.length) {
    await db.notification.deleteMany({ where: { relatedId: { in: notificationRelatedIds } } });
  }
  if (serviceIds?.length) await db.service.deleteMany({ where: { id: { in: serviceIds } } });
  if (productIds?.length) await db.product.deleteMany({ where: { id: { in: productIds } } });
  if (policyIds?.length) await db.fUPPolicy.deleteMany({ where: { id: { in: policyIds } } });
  if (paymentIds?.length) await db.payment.deleteMany({ where: { id: { in: paymentIds } } });
}
