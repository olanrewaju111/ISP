// Adhoc: purge leftover verification/test products from the dev catalogue so the
// wholesale purchase dropdown demos cleanly.
//
// Modes:
//   bun scripts/dev/adhoc/purge-test-products.ts            — list all products
//   bun scripts/dev/adhoc/purge-test-products.ts CODE [...] — DELETE the given codes
//
// Deletion goes through the platform endpoint (DELETE /api/products) so the
// documented in-use rule applies: unused plans hard-delete, plans referenced by
// vouchers/subscriptions/batches retire to INACTIVE (hidden from ACTIVE-only
// rails) while history stays intact. Every call is audited by the API itself.
const BASE = "http://localhost:3000";
const ADMIN = { email: "adebayo.ogundimu@heedfx.ng", password: "demo123" };

let cookie = "";
async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) },
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0]!;
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body } as { status: number; body: any };
}

const login = await api("/api/auth/login", { method: "POST", body: JSON.stringify(ADMIN) });
if (!login.body?.ok) { console.error("login failed", login); process.exit(1); }

const { status, body } = await api("/api/products?status=ALL");
if (!body?.ok) { console.error("list failed", status, body); process.exit(1); }

type P = { id: string; code: string; name: string; status: string; wholesaleNaira: number | null; retailNaira: number; activeSubs: number; vouchersIssued: number };
const products: P[] = body.data.products;

const args = process.argv.slice(2);
const prefixMode = args[0] === "--prefix";
const toPurge = prefixMode ? args.slice(1) : args;
if (toPurge.length === 0) {
  console.log("code | status | wholesale | retail | subs | vouchers | name");
  for (const p of products) {
    console.log(`${p.code} | ${p.status} | ${p.wholesaleNaira ?? "—"} | ${p.retailNaira} | ${p.activeSubs} | ${p.vouchersIssued} | ${p.name}`);
  }
  console.log(`\n${products.length} products total. Pass explicit codes, or --prefix PRD-VERIFY- PRD-ADV- ... to purge by code prefix.`);
  process.exit(0);
}

const targets = prefixMode
  ? products.filter((p) => toPurge.some((pre) => p.code.startsWith(pre)))
  : toPurge.map((code) => products.find((x) => x.code === code)).filter((p): p is P => !!p);
console.log(`purging ${targets.length} of ${products.length} products...`);

let deleted = 0, retired = 0, failed = 0;
for (const p of targets) {
  const del = await api(`/api/products?id=${encodeURIComponent(p.id)}`, { method: "DELETE" });
  if (!del.body?.ok) { console.error(`✗ ${p.code}: HTTP ${del.status}`, del.body?.error?.message ?? del.body?.error); failed++; process.exitCode = 1; continue; }
  if (del.body.data.deleted) { deleted++; console.log(`✓ ${p.code}: hard-deleted`); }
  else { retired++; console.log(`✓ ${p.code}: retired to ${del.body.data.product?.status ?? "INACTIVE"} (in use)`); }
}
console.log(`\ndone — hard-deleted ${deleted}, retired ${retired}, failed ${failed}`);
