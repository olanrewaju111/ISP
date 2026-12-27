// Prepare captive-portal demo stock (dev tooling only — Runbook §21):
//  1. log in as the Channel Agent demo account
//  2. sell 2 × Day Pass 24h as walk-in sales (the REAL retail path — codes
//     are only redeemable after a sale, BR-012)
//  3. print the full codes + one AVAILABLE central-stock code (read from the
//     DB: generation responses mask codes by design) for the NOT_SOLD_YET
//     negative test.
// Usage: bun scripts/dev/hotspot-demo-setup.ts
const BASE = "http://127.0.0.1:3000";

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`login failed: ${body?.error?.code} ${body?.error?.message} (${res.status})`);
  const cookie = res.headers.get("set-cookie") ?? "";
  const token = /hfx_session=([^;]+)/.exec(cookie)?.[1];
  if (!token) throw new Error(`no session cookie in login response (set-cookie: ${cookie.slice(0, 80)})`);
  return token;
}

async function api(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Cookie: `hfx_session=${token}`, ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`${path} failed: ${body?.error?.code} ${body?.error?.message} (${res.status})`);
  return body.data;
}

// --- agent session ---
const agentToken = await login("agent.freedomnet@heedfx.ng", "demo123");
const me = await api(agentToken, "/api/auth/me");
if (!me.user?.agentId) throw new Error("demo agent login did not carry an agentId — wrong account?");
const agentId = me.user.agentId as string;

const opts = await api(agentToken, "/api/vouchers/purchase-options") as { products: { id: string; code: string; name: string }[] };
const dayPass = opts.products.find((p) => p.code === "PRD-DAY-PASS") ?? opts.products[0]!;

const sale = await api(agentToken, "/api/vouchers", {
  method: "POST",
  body: JSON.stringify({ action: "AGENT_SELL", agentId, productId: dayPass.id, quantity: 2 }),
}) as { items: { code: string; retailNaira: number }[]; agentName: string };

// --- one AVAILABLE central-stock code for the negative test ---
const { PrismaClient } = await import("../../src/lib/prisma-client");
const db = new PrismaClient();
const available = await db.voucher.findFirst({
  where: { productId: dayPass.id, status: "AVAILABLE" },
  orderBy: { createdAt: "desc" },
  select: { code: true, status: true },
});
const alreadyRedeemed = await db.voucher.findFirst({
  where: { status: "REDEEMED", subscription: { status: "EXPIRED" } },
  orderBy: { redeemedAt: "desc" },
  select: { code: true, status: true },
});
await db.$disconnect();

console.log(JSON.stringify({
  agent: sale.agentName,
  productId: dayPass.id,
  product: dayPass.name,
  soldCodes: sale.items.map((i) => i.code),
  availableCode: available?.code ?? null,
  expiredRedeemedCode: alreadyRedeemed?.code ?? null,
}, null, 2));
