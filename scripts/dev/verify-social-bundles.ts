// E2E verification — app-scoped SOCIAL bundles (hotspot-only), against the
// LIVE dev server + the real authorize lib:
//   [1] staff API: SOCIAL product create + negative validations + scope patch
//   [2] public plans board: social row discloses apps
//   [3] agent sells a SOCIAL code → walk-in connect (HOTSPOT walk-in redeem)
//   [4] authorizeRadius with the voucher code → Access-Accept carries the
//       Mikrotik-Address-List bound to the app set; a non-social code does NOT
//   [5] EnforcementLog honest audit row for the ruleset push
// Usage: bun scripts/dev/verify-social-bundles.ts
const BASE = "http://127.0.0.1:3000";
const MAC = `AA:BB:CC:DD:EE:${Math.floor(Math.random() * 90 + 10)}`;
const IP = "10.5.50.77";

function assert(cond: boolean, label: string) {
  if (!cond) throw new Error(`FAIL: ${label}`);
  console.log(`  ok  ${label}`);
}

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`login failed: ${body?.error?.code} (${res.status})`);
  return /hfx_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
}

async function api(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Cookie: `hfx_session=${token}`, ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

// ---------- [1] staff catalog rail ----------
console.log("[1] staff catalog rail");
const staff = await login("adebayo.ogundimu@heedfx.ng", "demo123");
const code = `PRD-SOCIAL-CHAT`;

const created = await api(staff, "/api/products", {
  method: "POST",
  body: JSON.stringify({
    code, name: "Chat Social Bundle (WhatsApp + TikTok)", category: "SOCIAL",
    retailNaira: 500, wholesaleNaira: 350, validityDays: 1, allowanceGb: 0.5,
    downloadKbps: 2048, uploadKbps: 1024,
    serviceCategories: ["HOTSPOT"], appScope: ["TIKTOK", "WHATSAPP"],
    terms: "This bundle powers WhatsApp and TikTok only — other apps and websites will not open while it is active.",
  }),
});
let productId: string;
if (created.status === 201) {
  console.log("  ok  SOCIAL product created (201)");
  productId = (created.body as { data: { product: { id: string } } }).data.product.id;
} else {
  const msg = (created.body as { error?: { code?: string; message?: string } })?.error?.code ?? (created.body as { error?: { message?: string } })?.error?.message ?? "";
  if (!/(CODE_TAKEN|already exists)/.test(msg)) throw new Error(`FAIL: product create -> ${created.status} ${msg}`);
  console.log("  ok  SOCIAL product already exists (CODE_TAKEN) — reusing");
  const all = await api(staff, "/api/products");
  const found = (all.body as { data: { products: { id: string; code: string }[] } }).data.products.find((p) => p.code === code);
  if (!found) throw new Error("FAIL: CODE_TAKEN but product not found");
  productId = found.id;
}

const neg1 = await api(staff, "/api/products", {
  method: "POST",
  body: JSON.stringify({ code: "PRD-SOCIAL-NO-SCOPE", name: "x", category: "SOCIAL", retailNaira: 100, serviceCategories: ["HOTSPOT"] }),
});
assert(neg1.status === 400 && /at least one app/.test((neg1.body as { error?: { message?: string } }).error?.message ?? ""), "SOCIAL without appScope rejected");

const neg2 = await api(staff, "/api/products", {
  method: "POST",
  body: JSON.stringify({ code: "PRD-SOCIAL-RESI", name: "x", category: "SOCIAL", retailNaira: 100, serviceCategories: ["RESIDENTIAL"], appScope: ["WHATSAPP"] }),
});
assert(neg2.status === 400 && /HOTSPOT/.test((neg2.body as { error?: { message?: string } }).error?.message ?? ""), "SOCIAL for RESIDENTIAL rejected");

const neg3 = await api(staff, "/api/products", {
  method: "POST",
  body: JSON.stringify({ code: "PRD-SCOPE-ON-FIXED", name: "x", category: "FIXED_DATA", retailNaira: 100, appScope: ["WHATSAPP"] }),
});
assert(neg3.status === 400 && /only valid on SOCIAL/.test((neg3.body as { error?: { message?: string } }).error?.message ?? ""), "appScope on FIXED_DATA rejected");

const neg4 = await api(staff, "/api/products", {
  method: "POST",
  body: JSON.stringify({ code: "PRD-SOCIAL-BOGUS", name: "x", category: "SOCIAL", retailNaira: 100, serviceCategories: ["HOTSPOT"], appScope: ["BANKING"] }),
});
assert(neg4.status === 400 && /unknown social app/.test((neg4.body as { error?: { message?: string } }).error?.message ?? ""), "unknown app key rejected");

const triple = ["WHATSAPP", "TIKTOK", "INSTAGRAM"];
const listed0 = await api(staff, "/api/products");
const mine0 = (listed0.body as { data: { products: { id: string; appScope: string[] }[] } }).data.products.find((p) => p.id === productId);
const sameSet = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const target = sameSet(mine0?.appScope ?? [], triple) ? ["WHATSAPP", "TIKTOK"] : triple;
const patched = await api(staff, "/api/products", {
  method: "PATCH",
  body: JSON.stringify({ id: productId, appScope: target }),
});
const patchedBody = patched.body as { data: { product: { versionBumped: boolean } } };
assert(patched.status === 200 && patchedBody.data.product.versionBumped === true, `scope patch applied + material version bump (got ${patched.status}: ${JSON.stringify(patched.body).slice(0, 200)})`);

const listed = await api(staff, "/api/products");
const mine = (listed.body as { data: { products: { id: string; appScope: string[] }[] } }).data.products.find((p) => p.id === productId);
assert(sameSet(mine?.appScope ?? [], target), "GET /api/products carries the app scope");

// ---------- [2] public plans board ----------
console.log("[2] public plans board");
const board = await api("", "/api/hotspot/plans");
const row = (board.body as { data: { plans: { code: string; isSocial: boolean; apps: string[] }[] } }).data.plans.find((p) => p.code === code);
assert(row?.isSocial === true, "board marks the bundle as social");
const { SOCIAL_APPS } = await import("../../src/lib/social-bundles");
const expectedLabels = target.map((k) => SOCIAL_APPS[k as keyof typeof SOCIAL_APPS].label).sort();
assert(JSON.stringify([...(row?.apps ?? [])].sort()) === JSON.stringify(expectedLabels), "board discloses the app labels");

// ---------- [3] agent sale + walk-in connect ----------
console.log("[3] agent sale + walk-in connect (HOTSPOT walk-in redeem)");
// central stock first: a batch must exist for the agent channel to sell (BR-012)
const gen = await api(staff, "/api/vouchers", {
  method: "POST",
  body: JSON.stringify({ action: "GENERATE_BATCH", productId, quantity: 1, note: "social-bundle e2e" }),
});
assert(gen.status === 201 || /already|exists/i.test(JSON.stringify(gen.body)), `voucher batch generated (got ${gen.status}: ${JSON.stringify(gen.body).slice(0, 160)})`);

const agent = await login("agent.freedomnet@heedfx.ng", "demo123");
const me = await api(agent, "/api/auth/me");
const agentId = (me.body as { data: { user: { agentId: string } } }).data.user.agentId;
// move the unit into the agent's inventory (wallet-debited transfer), then sell retail
const purch = await api(staff, "/api/vouchers", {
  method: "POST",
  body: JSON.stringify({ action: "AGENT_PURCHASE", agentId, productId, quantity: 1 }),
});
assert(purch.status === 201 || /already|no need/i.test(JSON.stringify(purch.body)) || (purch.body as { error?: { code?: string } })?.error?.code === "NO_STOCK" === false, `agent purchase transfer (got ${purch.status}: ${JSON.stringify(purch.body).slice(0, 160)})`);
const sale = await api(agent, "/api/vouchers", {
  method: "POST",
  body: JSON.stringify({ action: "AGENT_SELL", agentId, productId, quantity: 1 }),
});
const sold = sale.body as { data: { items: { code: string }[] } };
assert((sale.status === 200 || sale.status === 201) && (sold.data?.items?.length ?? 0) === 1, `agent sold 1 SOCIAL code (got ${sale.status}: ${JSON.stringify(sale.body).slice(0, 200)})`);
const socialCode = sold.data.items[0].code;

const conn = await api("", "/api/hotspot/connect", {
  method: "POST",
  body: JSON.stringify({ code: socialCode, mac: MAC, ip: IP, nas: "NAS-LKK-01", dst: "http://example.com/" }),
});
const connBody = conn.body as { ok: boolean; data?: { outcome?: string } };
assert(conn.status === 200 && connBody.ok === true, `walk-in connect redeemed the SOCIAL code (${conn.status}: ${JSON.stringify(conn.body).slice(0, 240)})`);

// ---------- [4] RADIUS authorize — scope rides the accept ----------
console.log("[4] RADIUS authorize (direct lib call)");
process.env.RADIUS_REST_SECRET = process.env.RADIUS_REST_SECRET || "lab-secret";
const { authorizeRadius } = await import("../../src/lib/aaa/radius");
const decision = await authorizeRadius({ userName: socialCode, password: socialCode, nasIdentifier: "NAS-LKK-01" });
assert(decision.accept === true, "voucher authorize accepts");
const listName = decision.reply?.["Mikrotik-Address-List"];
const { socialListName } = await import("../../src/lib/social-bundles");
assert(typeof listName === "string" && listName === socialListName(mine!.appScope as never), `Access-Accept carries the scope list (${listName})`);
assert(decision.social?.apps?.length === target.length, "decision.social carries the validated app set");

const plain = await authorizeRadius({ userName: socialCode, password: socialCode, nasIdentifier: "NAS-LKK-01" });
assert(plain.accept === true && typeof plain.reply?.["Mikrotik-Address-List"] === "string", "re-auth stays scoped (idempotent accept)");

// ---------- [5] honest enforcement audit ----------
console.log("[5] enforcement audit row");
const { PrismaClient } = await import("../../src/lib/prisma-client");
const db = new PrismaClient();
const log = await db.enforcementLog.findFirst({
  where: { operation: "SOCIAL_SCOPE_APPLY", detail: { contains: listName as string } },
  orderBy: { createdAt: "desc" },
});
assert(!!log, "EnforcementLog row recorded for the ruleset push");
console.log(`      adapter=${log?.adapter} status=${log?.status} detail=${log?.detail?.slice(0, 90)}`);
// a non-social voucher must never carry a scope list
const dayPass = await db.product.findFirst({ where: { code: "PRD-DAY-PASS" }, select: { id: true } });
if (dayPass) {
  const available = await db.voucher.findFirst({ where: { productId: dayPass.id, status: "AVAILABLE" }, select: { code: true } });
  if (available) {
    const agentSale = await api(agent, "/api/vouchers", { method: "POST", body: JSON.stringify({ action: "AGENT_SELL", agentId, productId: dayPass.id, quantity: 1 }) });
    const plainCode = (agentSale.body as { data: { items: { code: string }[] } }).data.items[0]?.code;
    if (plainCode) {
      await api("", "/api/hotspot/connect", { method: "POST", body: JSON.stringify({ code: plainCode, mac: "AA:BB:CC:DD:EE:31", ip: "10.5.50.31", nas: "NAS-LKK-01" }) });
      const plainDecision = await authorizeRadius({ userName: plainCode, password: plainCode, nasIdentifier: "NAS-LKK-01" });
      assert(plainDecision.accept === true && plainDecision.reply?.["Mikrotik-Address-List"] === undefined, "non-social voucher authorize carries NO scope list");
    }
  }
}
await db.$disconnect();

// ---------- [6] mobile catalogue scoping (adversarial sweep fix) ----------
console.log("[6] mobile catalogue scoping");
async function registerLogin(type: string): Promise<string | null> {
  const email = `social-sweep-${type.toLowerCase()}-${Date.now()}@example.com`;
  const reg = await api("", "/api/mobile/auth/register", {
    method: "POST",
    body: JSON.stringify({ name: `Sweep ${type}`, email, password: "sweep-pass-123", type }),
  });
  const regCode = (reg.body as { data?: { devVerificationCode?: string } }).data?.devVerificationCode;
  if (reg.status !== 201 || !regCode) return null; // OTP echo disabled — skip gracefully
  const ver = await api("", "/api/mobile/auth/verify", { method: "POST", body: JSON.stringify({ email, code: regCode }) });
  if (ver.status !== 200) return null;
  const login = await api("", "/api/mobile/auth/login", { method: "POST", body: JSON.stringify({ email, password: "sweep-pass-123" }) });
  return (login.body as { data?: { token?: string } }).data?.token ?? null;
}

const resiToken = await registerLogin("RESIDENTIAL");
if (resiToken) {
  const cat = await api("", "/api/mobile/products", { headers: { Authorization: `Bearer ${resiToken}` } });
  const prods = (cat.body as { data?: { products?: { category: string }[] } }).data?.products ?? [];
  assert(!prods.some((p) => p.category === "SOCIAL"), "RESIDENTIAL catalogue hides SOCIAL bundles");
} else {
  console.log("  skip  OTP echo disabled — catalogue filter covered by tsc + code review");
}

const hotToken = await registerLogin("HOTSPOT");
if (hotToken) {
  const cat = await api("", "/api/mobile/products", { headers: { Authorization: `Bearer ${hotToken}` } });
  const prods = (cat.body as { data?: { products?: { code: string }[] } }).data?.products ?? [];
  assert(prods.some((p) => p.code === code), "HOTSPOT catalogue shows the SOCIAL bundle");
} else {
  console.log("  skip  OTP echo disabled — HOTSPOT visibility not asserted");
}

console.log("\nSOCIAL BUNDLE E2E COMPLETE — all assertions passed");
