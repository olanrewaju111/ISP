// Prepare captive-portal demo stock (dev tooling only — Runbook §21):
//  1. log in as the Channel Agent demo account
//  2. sell 2 × Day Pass 24h as walk-in sales (the REAL retail path — codes
//     are only redeemable after a sale, BR-012)
//  3. report masked voucher-code hints for the NOT_SOLD_YET negative test.
// Set HFX_DEMO_AGENT_EMAIL and HFX_DEMO_AGENT_PASSWORD before running.
// Full voucher codes are shown only with the explicit --reveal-vouchers flag.
// Usage: bun scripts/dev/hotspot-demo-setup.ts [--reveal-vouchers]
const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const agentEmail = process.env.HFX_DEMO_AGENT_EMAIL?.trim();
const agentPassword = process.env.HFX_DEMO_AGENT_PASSWORD;
if (!agentEmail || !agentPassword) {
  throw new Error("HFX_DEMO_AGENT_EMAIL and HFX_DEMO_AGENT_PASSWORD are required");
}
const revealVoucherCodes = process.argv.includes("--reveal-vouchers");

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`demo login request failed (HTTP ${res.status})`);
  const cookie = res.headers.get("set-cookie") ?? "";
  const token = /hfx_session=([^;]+)/.exec(cookie)?.[1];
  if (!token) throw new Error("login response did not include the expected session cookie");
  return token;
}

async function api(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Cookie: `hfx_session=${token}`, ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`demo API request failed (HTTP ${res.status})`);
  return body.data;
}

// --- agent session ---
const agentToken = await login(agentEmail, agentPassword);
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
let available: { code: string; status: string } | null = null;
let alreadyRedeemed: { code: string; status: string } | null = null;
try {
  available = await db.voucher.findFirst({
    where: { productId: dayPass.id, status: "AVAILABLE" },
    orderBy: { createdAt: "desc" },
    select: { code: true, status: true },
  });
  alreadyRedeemed = await db.voucher.findFirst({
    where: { status: "REDEEMED", subscription: { status: "EXPIRED" } },
    orderBy: { redeemedAt: "desc" },
    select: { code: true, status: true },
  });
} finally {
  await db.$disconnect();
}

const displayVoucherCode = (code: string | null | undefined) => {
  if (!code) return null;
  return revealVoucherCodes ? code : `••••-••••-${code.slice(-4)}`;
};
if (revealVoucherCodes) {
  console.warn("Explicit voucher-code disclosure enabled; protect this terminal output.");
}
console.log(JSON.stringify({
  product: dayPass.name,
  soldVoucherCount: sale.items.length,
  soldVoucherCodes: sale.items.map((item) => displayVoucherCode(item.code)),
  availableVoucherCode: displayVoucherCode(available?.code),
  expiredRedeemedVoucherCode: displayVoucherCode(alreadyRedeemed?.code),
  voucherCodesMasked: !revealVoucherCodes,
}, null, 2));
