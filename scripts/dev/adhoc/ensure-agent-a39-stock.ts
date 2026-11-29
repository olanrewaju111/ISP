// a39 fixture prep — ensure the demo agent (Emeka Duru / FreedomNet Hub) has
// PURCHASHED-but-unsold voucher stock so the new searchable "Record sale"
// picker renders real rows in the browser screenshots. If the agent already
// holds unsold codes this is a no-op; otherwise it wholesale-purchases the
// smallest option once through the ordinary AGENT_PURCHASE rail (same as the
// dialog submits) — no direct DB writes, so the audit trail stays truthful.
import { db } from "../../src/lib/db"; // eslint-disable-line import/no-relative-packages

const BASE = "http://localhost:3000";
const EMAIL = "agent.freedomnet@heedfx.ng";
const PASSWORD = "demo123";

async function main() {
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!login.ok) throw new Error(`login failed ${login.status}: ${await login.text()}`);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const h = { cookie, "content-type": "application/json" };

  const me = await (await fetch(`${BASE}/api/auth/me`, { headers: h })).json();
  const agentId = me?.data?.user?.agentId;
  if (!agentId) throw new Error(`demo agent has no agentId — me: ${JSON.stringify(me).slice(0, 160)}`);

  const inv = await (await fetch(`${BASE}/api/vouchers/inventory?pageSize=1`, { headers: h })).json();
  const total = inv?.data?.total ?? inv?.total ?? 0;
  console.log(`[fixture] agent ${agentId} unsold codes: ${total}`);
  if (total >= 3) {
    console.log("[fixture] stock ok — no purchase needed");
    return;
  }

  const optsRes = await fetch(`${BASE}/api/vouchers/purchase-options`, { headers: h });
  const opts = await optsRes.json();
  const products = opts?.data?.products ?? opts?.products;
  if (!optsRes.ok || !products?.length) throw new Error(`no purchase-options (${optsRes.status}) — cannot seed stock: ${JSON.stringify(opts).slice(0, 160)}`);
  const cheapest = [...products].sort((a: { wholesaleNaira: number }, b: { wholesaleNaira: number }) => a.wholesaleNaira - b.wholesaleNaira)[0];
  console.log(`[fixture] buying 5 × ${cheapest.name} @ ₦${cheapest.wholesaleNaira}`);

  const buy = await fetch(`${BASE}/api/vouchers`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({ action: "AGENT_PURCHASE", agentId, productId: cheapest.id, quantity: 5 }),
  });
  const body = await buy.text();
  if (!buy.ok) throw new Error(`AGENT_PURCHASE failed ${buy.status}: ${body.slice(0, 200)}`);
  const after = await (await fetch(`${BASE}/api/vouchers/inventory?pageSize=1`, { headers: h })).json();
  console.log(`[fixture] purchase ok — unsold codes now: ${after?.data?.total ?? after?.total}`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
