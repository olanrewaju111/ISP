// Heedfx ISP — adversarial verification suite.
// Exercises the security hardening and functional fixes as executable evidence:
//   AX-01..15  authorisation & validation walls (cross-role HTTP probes)
//   AX-16..20  brute-force limits, hash upgrade, OTP echo gate, portal IDOR
//   AX-21..27  voucher engine edge cases (fractional qty, expiry, buyer, monthly reset)
//   AX-28..30  input abuse probes
//   AX-31..42  money-path & portal hardening (settle precondition, FLW webhook-only,
//              refund atomic claim + Σ cap, credit idempotency, fund cap, register/
//              reset per-account limits, session revocation on reset, payload abuse,
//              AGENT catalogue projection)
//   AX-43..46  AAA hardening (NAS binding, generic reject oracle, counter clamp,
//              shared-secret brute-force gate)
//   AX-47      zero-drift tripwire (shared fixture wallet exits at entry balance)
//   AX-48..50  BR-042 advertising HTTP layer (four-eyes approval, consent gate,
//              consented serving + pixel counting + targeting + opt-out)
//   AX-51..57  Stage 3 trade path — BR-012/BR-016 go-live over HTTP: cross-agent
//              walls, redeem/generate denial, code masking + batch metadata,
//              status/stock atomicity, concurrent purchase and sell races,
//              agent prepaid wallet zero-drift tripwire
//   AX-58..61  round-2 hardening + Stage-8 billing — CSV formula-injection
//              neutralization over real exports, list pagination abuse
//              (negative/deep/dump), per-account login brute-force 429, and
//              Stage-8 billing/analytics privacy + permission walls
//   AX-62      cross-process sequence collision — purchase retries through
//              P2002 with a reference re-sync instead of a raw 500
//   AX-67      concurrent customer service creation respects the 12-line cap
// Mixes HTTP probes against the running dev server with lib/DB-level checks
// (bun resolves @/ aliases). Fixtures are neutralised at the end.
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const { hashPassword, verifyPassword, isLegacyHash } = await import("../../src/lib/auth");
const { hashCustomerPassword, verifyCustomerPassword, isLegacyCustomerHash, otpEchoEnabled } = await import("../../src/lib/customer-auth");
const { generateBatch, agentPurchase, agentSellVoucher, redeemVoucher, VoucherError } = await import("../../src/lib/voucher");
const { creditWallet, debitWallet } = await import("../../src/lib/wallet");
const { runAllProcessors } = await import("../../src/lib/processors");

const BASE = "http://localhost:3000";
const DEMO_PASSWORD = process.env.HFX_DEMO_SEED_PASSWORD ?? "demo123";
const TS = Date.now().toString(36);

// Zero-drift tripwire (AX-47): capture the shared fixture wallet's entry balance so the
// end of the suite can prove the probes left it untouched. History: AX-34/35 neutralisation
// once decremented the balance for ledger-only FIXTURE rows (FUND-/legacy REF-) that never
// moved the balance, silently draining 160_000 kobo per run and eventually driving the
// wallet negative — which then broke the rules suite's reconciliation debit.
const entryAccount0 = await db.customerAccount.findFirst({ include: { wallet: true } });
const entryWalletId = entryAccount0?.wallet?.id ?? "";
const entryWalletBalance = entryAccount0?.wallet?.balance ?? 0;
let pass = 0, fail = 0;
function check(ax: string, name: string, ok: boolean, evidence: string) {
  if (ok) { pass++; console.log(`PASS  ${ax}  ${name} — ${evidence}`); }
  else { fail++; console.log(`FAIL  ${ax}  ${name} — ${evidence}`); }
}
async function expectErr(fn: () => Promise<any>, code: string): Promise<boolean> {
  try { await fn(); return false; }
  catch (e: any) {
    return e?.code === code || String(e?.message ?? "").includes(code)
      ? true
      : (console.log(`      unexpected error: ${e?.code ?? e?.message}`), false);
  }
}

// ---------------------------------------------------------------- HTTP helpers
type Session = { email: string; cookie: string };
async function login(email: string, password = DEMO_PASSWORD): Promise<Session> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0];
  return { email, cookie };
}
async function call(s: Session | null, method: string, path: string, body?: unknown, cookieOverride?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: BASE, ...(s ? { Cookie: s.cookie } : {}), ...(cookieOverride ? { Cookie: cookieOverride } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* non-json */ }
  return { status: res.status, json };
}

// ---------------------------------------------------------------- sessions
const SUPER = await login("adebayo.ogundimu@heedfx.ng");
const ISP_ADMIN = await login("funmi.adeleke@heedfx.ng");
const FINANCE = await login("chinedu.okafor@heedfx.ng");
const MARKETING = await login("amaka.eze@heedfx.ng");
const SUPPORT_MGR = await login("ibrahim.musa@heedfx.ng");
const SUPPORT_AGENT = await login("ngozi.balogun@heedfx.ng");
const AGENT_MGR = await login("yusuf.abdulkarim@heedfx.ng");
const AUDITOR = await login("ifeoma.nwachukwu@heedfx.ng");
const AGENT = await login("agent.freedomnet@heedfx.ng");
if (!SUPER.cookie || !AGENT.cookie) { console.log("FATAL: dev server not reachable / logins failed"); process.exit(1); }

// staff login upgrade evidence (legacy seeded hash -> hfx2 after successful login)
const superUser = await db.user.findUnique({ where: { email: "adebayo.ogundimu@heedfx.ng" } });
check("AX-31", "staff login upgrades legacy hash to scrypt", !!superUser && superUser.passwordHash.startsWith("hfx2:") && await verifyPassword(DEMO_PASSWORD, superUser.passwordHash),
  `passwordHash prefix ${superUser?.passwordHash.slice(0, 5) ?? "?"}`);

// ---------------------------------------------------------------- A. authz walls
{
  const r = await call(null, "POST", "/api/advertising", { action: "CREATE_ADVERTISER", name: `Sneaky ${TS}` });
  check("AX-01", "advertising POST unauthenticated -> 401", r.status === 401, `HTTP ${r.status}`);
}
{
  const r = await call(SUPPORT_AGENT, "POST", "/api/advertising", { action: "CREATE_ADVERTISER", name: `Sneaky ${TS}` });
  check("AX-02", "advertising POST without products.write -> 403", r.status === 403, `HTTP ${r.status}`);
}
{
  const r = await call(AGENT, "GET", "/api/dashboard");
  check("AX-03", "dashboard blocked for AGENT (no dashboard.view)", r.status === 403, `HTTP ${r.status}`);
}
{
  const r = await call(AUDITOR, "GET", "/api/dashboard");
  check("AX-04", "dashboard blocked for AUDITOR (no dashboard.view)", r.status === 403, `HTTP ${r.status}`);
}
{
  const r = await call(FINANCE, "GET", "/api/dashboard");
  const okShape = r.status === 200 && r.json?.data?.finance && r.json.data.network === undefined && r.json.data.marketing === undefined;
  check("AX-05", "FINANCE dashboard: finance present, network/marketing stripped", okShape,
    `HTTP ${r.status}, finance=${!!r.json?.data?.finance}, network=${r.json?.data?.network === undefined}`);
}
{
  const r = await call(ISP_ADMIN, "GET", "/api/dashboard");
  const okShape = r.status === 200 && r.json?.data?.network && typeof r.json.data.management.revenueMonthNaira === "number";
  check("AX-06", "ISP_ADMIN dashboard: full finance+network view", okShape, `HTTP ${r.status}`);
}
{
  const rA = await call(AUDITOR, "GET", "/api/settings");
  const rS = await call(SUPER, "GET", "/api/settings");
  check("AX-07", "settings GET tightened to settings.write", rA.status === 403 && rS.status === 200, `auditor HTTP ${rA.status}, super HTTP ${rS.status}`);
}
{
  const rM = await call(MARKETING, "GET", "/api/fup");
  const rI = await call(ISP_ADMIN, "GET", "/api/fup");
  check("AX-08", "fup GET (customer usage) blocked for MARKETING", rM.status === 403 && rI.status === 200, `marketing HTTP ${rM.status}, ispadmin HTTP ${rI.status}`);
}
{
  const r = await call(AGENT, "GET", "/api/vouchers?pageSize=5");
  const data = r.json?.data;
  const centralLeak = (data?.byStatus?.AVAILABLE ?? 0) > 0;
  const batchLeak = (data?.batches ?? []).some((b: any) => b.createdBy !== "—" || b.quantity > 1000000 && b.quantity > 0);
  check("AX-09", "AGENT voucher view scoped (no central counts/batch metadata)",
    r.status === 200 && !centralLeak && !batchLeak,
    `byStatus AVAILABLE=${data?.byStatus?.AVAILABLE ?? 0}, batches=${data?.batches?.length ?? 0} all owned`);
}
{
  const other = await db.agent.findFirst({ where: { code: "AG-002" } });
  const r = await call(AGENT, "POST", "/api/vouchers", { action: "AGENT_PURCHASE", agentId: other!.id, productId: (await db.product.findFirst({ where: { wholesalePrice: { not: null } } }))!.id, quantity: 1 });
  check("AX-10", "AGENT purchase for another agent -> 403 (BR-016)", r.status === 403, `HTTP ${r.status}`);
}
{
  const r = await call(AGENT, "GET", "/api/customers?pageSize=10");
  check("AX-64", "AGENT cannot enumerate the global customer directory", r.status === 403,
    `HTTP ${r.status} — customers.read remains staff-only`);
}
{
  const account = await db.customerAccount.findFirst();
  const r = await call(AGENT, "POST", "/api/vouchers", {
    action: "AGENT_SELL", agentId: (await db.agent.findFirst({ where: { code: "AG-001" } }))!.id,
    productId: (await db.product.findFirst({ where: { wholesalePrice: { not: null } } }))!.id, quantity: 1, buyerAccountId: account!.id,
  });
  check("AX-65", "AGENT cannot bind a retail sale to an arbitrary customer account", r.status === 403,
    `HTTP ${r.status} — customer account association is privileged staff-only`);
}
{
  // AX-66: suspension is a transaction boundary for agent trading, but must
  // not invalidate a voucher that was already sold to a customer.
  const agent = await db.agent.findFirst({ where: { code: "AG-001" } });
  const product = await db.product.findFirst({ where: { wholesalePrice: { not: null }, status: "ACTIVE" }, orderBy: { wholesalePrice: "asc" } });
  const service = await db.service.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
  const agentWallet = agent ? await db.wallet.findUnique({ where: { agentId: agent.id } }) : null;
  if (!agent || !product || !service || !agentWallet) {
    check("AX-66", "agent suspension blocks new trades but preserves already-sold voucher redemption", false, "missing agent/product/service/prepaid wallet fixture");
  } else {
    const inventoryBefore = await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: agent.id, productId: product.id } } });
    const centralBefore = await db.voucher.findMany({
      where: { productId: product.id, status: "AVAILABLE", ownerAgentId: null },
      orderBy: { createdAt: "asc" }, take: 2,
      select: { id: true, code: true, wholesaleCost: true, soldAt: true, soldToAccount: true, redeemedAt: true },
    });
    const ledgerIdsBefore = (await db.walletLedger.findMany({ where: { walletId: agentWallet.id }, select: { id: true } })).map((row) => row.id);
    const walletBalanceBefore = agentWallet.balance;
    const agentBefore = { status: agent.status, monthlySpendKobo: agent.monthlySpendKobo, spendMonth: agent.spendMonth };
    let voucherIds: string[] = [];
    let redeemedSubscriptionId: string | null = null;
    let sellBlocked = false;
    let purchaseBlocked = false;
    let soldVoucherRedeemed = false;
    try {
      if (centralBefore.length !== 2) throw new Error("AX-66 requires two central vouchers");
      const purchase = await agentPurchase({ agentId: agent.id, productId: product.id, quantity: 2, actor: null });
      const [soldCode, heldCode] = purchase.codes;
      voucherIds = centralBefore.map((v) => v.id);
      await agentSellVoucher({ agentId: agent.id, voucherCode: soldCode, actor: null });
      const soldVoucher = await db.voucher.findUniqueOrThrow({ where: { code: soldCode } });
      await db.agent.update({ where: { id: agent.id }, data: { status: "SUSPENDED" } });
      sellBlocked = await expectErr(
        () => agentSellVoucher({ agentId: agent.id, voucherCode: heldCode, actor: null }),
        "AGENT_INACTIVE",
      );
      purchaseBlocked = await expectErr(
        () => agentPurchase({ agentId: agent.id, productId: product.id, quantity: 1, actor: null }),
        "AGENT_INACTIVE",
      );
      const redeemed = await redeemVoucher({ code: soldCode, serviceId: service.id, actor: null });
      const subscription = await db.subscription.findFirst({ where: { voucherId: soldVoucher.id } });
      redeemedSubscriptionId = subscription?.id ?? null;
      const currentVoucher = await db.voucher.findUnique({ where: { id: soldVoucher.id } });
      soldVoucherRedeemed = !!redeemed && currentVoucher?.status === "REDEEMED" && subscription?.status === "ACTIVE";
      check(
        "AX-66",
        "suspended agent cannot buy/sell, but previously sold voucher remains redeemable",
        sellBlocked && purchaseBlocked && soldVoucherRedeemed,
        `sell blocked=${sellBlocked}; purchase blocked=${purchaseBlocked}; sold voucher status=${currentVoucher?.status ?? "missing"}; subscription=${subscription?.status ?? "missing"}`,
      );
    } catch (error) {
      check("AX-66", "suspended agent cannot buy/sell, but previously sold voucher remains redeemable", false,
        error instanceof Error ? error.message : String(error));
    } finally {
      await db.agent.update({ where: { id: agent.id }, data: agentBefore });
      if (redeemedSubscriptionId) {
        await db.notification.deleteMany({ where: { relatedId: redeemedSubscriptionId } });
        await db.subscriptionEvent.deleteMany({ where: { subscriptionId: redeemedSubscriptionId } });
        await db.subscription.deleteMany({ where: { id: redeemedSubscriptionId } });
      }
      if (voucherIds.length) {
        await db.voucherTransaction.deleteMany({ where: { voucherId: { in: voucherIds } } });
        for (const prior of centralBefore) {
          await db.voucher.update({
            where: { id: prior.id },
            data: {
              status: "AVAILABLE",
              ownerAgent: { disconnect: true },
              wholesaleCost: prior.wholesaleCost,
              soldAt: prior.soldAt,
              soldToAccount: prior.soldToAccount,
              redeemedAt: prior.redeemedAt,
            },
          });
        }
      }
      if (inventoryBefore) {
        await db.agentInventory.update({
          where: { agentId_productId: { agentId: agent.id, productId: product.id } },
          data: {
            quantity: inventoryBefore.quantity,
            quantitySold: inventoryBefore.quantitySold,
            wholesaleCostSnapshot: inventoryBefore.wholesaleCostSnapshot,
          },
        });
      } else {
        await db.agentInventory.deleteMany({ where: { agentId: agent.id, productId: product.id } });
      }
      const ledgerIdsAfter = (await db.walletLedger.findMany({ where: { walletId: agentWallet.id }, select: { id: true } })).map((row) => row.id);
      const newLedgerIds = ledgerIdsAfter.filter((id) => !ledgerIdsBefore.includes(id));
      if (newLedgerIds.length) await db.walletLedger.deleteMany({ where: { id: { in: newLedgerIds } } });
      await db.wallet.update({ where: { id: agentWallet.id }, data: { balance: walletBalanceBefore } });
    }
  }
}
{
  const t = await db.supportTicket.findFirst();
  const r = await call(SUPPORT_MGR, "PATCH", `/api/support/${t!.id}`, { action: "SET_PRIORITY", priority: "WHENEVER" });
  check("AX-11", "support SET_PRIORITY rejects invalid value", r.status === 400, `HTTP ${r.status}`);
}
{
  const p = await db.promotion.findFirst();
  const r = await call(MARKETING, "POST", "/api/promotions", { action: "SET_STATUS", promotionId: p!.id, status: "GONE" });
  check("AX-12", "promotions SET_STATUS rejects invalid value", r.status === 400, `HTTP ${r.status}`);
}
{
  const camp = await db.advertisingCampaign.findFirst();
  // FR-ADV-005 isolation: advertising.write holders only (ISP_ADMIN lost ad admin
  // when the dedicated permission landed — an ISP_ADMIN call is 403, covered by AX-02's wall).
  const r = await call(MARKETING, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: camp!.id, status: "HACKED" });
  check("AX-13", "advertising SET_STATUS rejects invalid value", r.status === 400, `HTTP ${r.status}`);
}
{
  const [c1, c2] = await Promise.all([
    db.customer.findFirst({ orderBy: { createdAt: "asc" } }),
    db.customer.findFirst({ orderBy: { createdAt: "desc" }, where: { id: { not: (await db.customer.findFirst({ orderBy: { createdAt: "asc" } }))!.id } } }),
  ]);
  const r1 = await call(ISP_ADMIN, "PATCH", `/api/customers/${c1!.id}`, { status: "GODMODE" });
  const r2 = await call(ISP_ADMIN, "PATCH", `/api/customers/${c1!.id}`, { email: c2!.email });
  check("AX-14", "customer PATCH rejects invalid status + duplicate email", r1.status === 400 && r2.status === 400, `status HTTP ${r1.status}, email HTTP ${r2.status}`);
}
{
  const t = await db.supportTicket.findFirst();
  const r = await call(SUPPORT_MGR, "PATCH", `/api/support/${t!.id}`, { action: "ASSIGN", assignedToId: "nonexistent-user-id" });
  check("AX-15", "support ASSIGN rejects unknown staff id", r.status === 400, `HTTP ${r.status}`);
}

// ---------------------------------------------------------------- B. brute force & credentials
{
  let saw429 = false;
  for (let i = 0; i < 12; i++) {
    const res = await fetch(`${BASE}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `brute.probe.${TS}@heedfx.ng`, password: "wrong" }),
    });
    if (res.status === 429) saw429 = true;
  }
  check("AX-16", "staff login rate-limits after 10 attempts/min", saw429, "429 observed in 12-attempt burst");
}
{
  const legacy = (await import("node:crypto")).createHash("sha256").update("hfx-demo:demo123").digest("hex");
  const h = await hashPassword("probe-pw-1");
  const sub = [
    ["fresh scrypt verify", await verifyPassword("probe-pw-1", h)],
    ["wrong pw rejected", !await verifyPassword("different", h)],
    ["legacy demo verified", await verifyPassword("demo123", legacy)],
    ["legacy flagged", isLegacyHash(legacy)],
    ["portal scrypt roundtrip", await verifyCustomerPassword("portal-pass-9", await hashCustomerPassword("portal-pass-9"))],
    ["portal legacy verified", await verifyCustomerPassword("demo123", (await import("node:crypto")).createHash("sha256").update("hfx-portal:demo123").digest("hex"))],
  ] as [string, boolean][];
  const bad = sub.filter(([, ok]) => !ok).map(([n]) => n);
  check("AX-17", "scrypt hashing: fresh hfx2/cfx2 verify, legacy verified", h.startsWith("hfx2:") && bad.length === 0,
    bad.length ? `failed: ${bad.join(", ")}` : "all 6 sub-checks + hfx2 prefix");
}
{
  const savedEnv = process.env.HFX_EXPOSE_OTP_IN_RESPONSE;
  process.env.HFX_EXPOSE_OTP_IN_RESPONSE = "0";
  const gatedOff = otpEchoEnabled() === false;
  process.env.HFX_EXPOSE_OTP_IN_RESPONSE = "1";
  const gatedOn = otpEchoEnabled() === true;
  delete process.env.HFX_EXPOSE_OTP_IN_RESPONSE;
  process.env.NODE_ENV = "production";
  const prodDefault = otpEchoEnabled() === false;
  process.env.NODE_ENV = "development";
  const devDefault = otpEchoEnabled() === true;
  if (savedEnv !== undefined) process.env.HFX_EXPOSE_OTP_IN_RESPONSE = savedEnv;
  check("AX-18", "OTP echo gate: off via env, forced on, secure prod default", gatedOff && gatedOn && prodDefault && devDefault,
    `env0=${gatedOff} env1=${gatedOn} prod=${prodDefault} dev=${devDefault}`);
}
{
  const rUnknown = await call(null, "POST", "/api/mobile/auth/reset", { email: `nobody.${TS}@heedfx.ng` });
  const unknownClean = rUnknown.status === 200 && rUnknown.json?.data?.requested === true && rUnknown.json?.data?.devVerificationCode === undefined;
  let saw429 = false;
  for (let i = 0; i < 12; i++) {
    const res = await fetch(`${BASE}/api/mobile/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `brute.portal.${TS}@heedfx.ng`, password: "wrong" }),
    });
    if (res.status === 429) saw429 = true;
  }
  check("AX-19", "portal reset anti-enumeration + portal login rate-limit", unknownClean && saw429,
    `unknown email -> HTTP ${rUnknown.status} no code; portal 429=${saw429}`);
}
{
  // portal IDOR probe: register a brand-new portal identity (own account) and
  // try to flip auto-renew on a subscription belonging to a different account
  const reg = await call(null, "POST", "/api/mobile/auth/register", {
    name: `IDOR Probe ${TS}`, email: `portal.probe.${TS}@heedfx.ng`, password: "portal-pass-9",
  });
  const myAccountId = reg.json?.data?.accountId;
  const otherSub = await db.subscription.findFirst({
    where: { customerAccountId: { not: myAccountId ?? "none" } },
    orderBy: { createdAt: "desc" },
  });
  const lr = await call(null, "POST", "/api/mobile/auth/login", { email: `portal.probe.${TS}@heedfx.ng`, password: "portal-pass-9" });
  const token = lr.json?.data?.token;
  const r = otherSub && token
    ? await fetch(`${BASE}/api/mobile/subscriptions/${otherSub.id}/auto-renew`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ enabled: true }),
      }).then((x) => x.status)
    : 404;
  // neutralise fixture (FK order: sessions -> portal user -> wallet -> account -> customer)
  const probeUser = await db.customerPortalUser.findUnique({ where: { email: `portal.probe.${TS}@heedfx.ng` }, include: { account: { select: { id: true, customerId: true } } } });
  if (probeUser) {
    await db.customerSession.deleteMany({ where: { portalUserId: probeUser.id } });
    await db.customerPortalUser.delete({ where: { id: probeUser.id } });
    await db.wallet.deleteMany({ where: { customerAccountId: probeUser.account.id } });
    await db.customerAccount.delete({ where: { id: probeUser.account.id } });
    await db.customer.delete({ where: { id: probeUser.account.customerId } });
  }
  check("AX-20", "portal user cannot mutate another account's subscription", reg.status === 201 && (lr.status === 200) && (r === 404 || r === 403),
    `register HTTP ${reg.status}, cross-account auto-renew HTTP ${r}`);
}

// ---------------------------------------------------------------- customer service cap concurrency
{
  // AX-67: concurrent service creation at the 11/12 boundary must not exceed
  // the per-account cap. This is an HTTP-level probe against the real route.
  const email = `service.cap.${TS}@heedfx.ng`;
  let accountId = "";
  let statuses: number[] = [];
  let finalCount = -1;
  try {
    const reg = await call(null, "POST", "/api/mobile/auth/register", {
      name: `Service Cap Probe ${TS}`, email, password: "service-cap-pass-9",
    });
    const lr = await call(null, "POST", "/api/mobile/auth/login", { email, password: "service-cap-pass-9" });
    const token = lr.json?.data?.token;
    const portalUser = await db.customerPortalUser.findUnique({
      where: { email }, include: { account: { select: { id: true } } },
    });
    accountId = portalUser?.account.id ?? "";
    if (reg.status !== 201 || lr.status !== 200 || !token || !accountId) {
      throw new Error(`fixture setup failed: register=${reg.status}, login=${lr.status}, account=${!!accountId}`);
    }
    for (let i = 0; i < 11; i++) {
      await db.service.create({
        data: {
          code: `HFX-S-CAP-${TS}-${i}`,
          customerAccountId: accountId,
          type: "PPPOE",
          name: `Cap fixture ${i}`,
          locationText: "CI service-cap concurrency fixture",
          nasDeviceId: null,
          networkIdentity: `service-cap-${TS}-${i}`,
          status: "PENDING_INSTALL",
          notes: "Temporary adversarial test fixture",
        },
      });
    }
    const responses = await Promise.all(Array.from({ length: 5 }, async (_, i) => {
      const response = await fetch(`${BASE}/api/mobile/services`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: `Concurrent line ${i}`, locationText: "CI concurrency probe", type: "PPPOE" }),
      });
      return response.status;
    }));
    statuses = responses;
    finalCount = await db.service.count({ where: { customerAccountId: accountId } });
  } catch (error) {
    console.error("AX-67 fixture/probe error:", error instanceof Error ? error.message : String(error));
  } finally {
    const portalUser = await db.customerPortalUser.findUnique({
      where: { email }, include: { account: { select: { id: true, customerId: true } } },
    });
    const cleanupAccountId = portalUser?.account.id ?? accountId;
    if (cleanupAccountId) {
      const fixtureServices = await db.service.findMany({
        where: { customerAccountId: cleanupAccountId },
        select: { id: true },
      });
      if (fixtureServices.length) {
        await db.auditLog.deleteMany({
          where: {
            action: "SERVICE_CREATE",
            entityType: "Service",
            entityId: { in: fixtureServices.map((service) => service.id) },
          },
        });
      }
      await db.service.deleteMany({ where: { customerAccountId: cleanupAccountId } });
    }
    if (portalUser) {
      await db.auditLog.deleteMany({
        where: {
          entityType: "CustomerPortalUser",
          entityId: portalUser.id,
          action: { in: ["PORTAL_REGISTER", "PORTAL_LOGIN"] },
        },
      });
      await db.customerSession.deleteMany({ where: { portalUserId: portalUser.id } });
      await db.customerPortalUser.delete({ where: { id: portalUser.id } });
      await db.wallet.deleteMany({ where: { customerAccountId: portalUser.account.id } });
      await db.customerAccount.delete({ where: { id: portalUser.account.id } });
      await db.customer.delete({ where: { id: portalUser.account.customerId } });
    }
  }
  const succeeded = statuses.filter((status) => status === 201).length;
  const capRejected = statuses.filter((status) => status === 400).length;
  check("AX-67", "concurrent customer service creation cannot exceed the 12-line account cap",
    succeeded === 1 && capRejected === 4 && finalCount === 12,
    `HTTP statuses=[${statuses.join(",")}], successful creates=${succeeded}, cap rejections=${capRejected}, final account services=${finalCount}`);
}

// AX-68: customer auto-renew preference, event and audit must commit atomically.
{
  const email = `auto.renew.atomic.${TS}@heedfx.ng`;
  let accountId = "";
  let customerId = "";
  let portalUserId = "";
  let serviceId = "";
  let subscriptionId = "";
  let productId = "";
  try {
    const reg = await call(null, "POST", "/api/mobile/auth/register", {
      name: `Auto Renew Atomicity Probe ${TS}`, email, password: "auto-renew-pass-9",
    });
    const loginResult = await call(null, "POST", "/api/mobile/auth/login", { email, password: "auto-renew-pass-9" });
    const token = loginResult.json?.data?.token as string | undefined;
    const portalUser = await db.customerPortalUser.findUnique({
      where: { email }, include: { account: { select: { id: true, customerId: true } } },
    });
    accountId = portalUser?.account.id ?? "";
    customerId = portalUser?.account.customerId ?? "";
    portalUserId = portalUser?.id ?? "";
    const product = await db.product.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
    productId = product?.id ?? "";
    if (reg.status !== 201 || loginResult.status !== 200 || !token || !portalUser || !product) {
      throw new Error(`fixture setup failed: register=${reg.status}, login=${loginResult.status}, account=${!!accountId}, product=${!!product}`);
    }
    const service = await db.service.create({
      data: {
        code: `HFX-S-AUTO-${TS}`, customerAccountId: accountId, type: "PPPOE",
        name: "Auto-renew atomicity fixture", locationText: "CI fixture",
        nasDeviceId: null, networkIdentity: `auto-renew-${TS}`,
        status: "PENDING_INSTALL", notes: "Temporary auto-renew atomicity fixture",
      },
    });
    serviceId = service.id;
    const subscription = await db.subscription.create({
      data: {
        reference: `HFX-SUB-AUTO-${TS}`, customerAccountId: accountId,
        serviceId, productId, status: "ACTIVE", source: "WALLET", autoRenew: false,
        dataAllowanceMb: product.dataAllowanceMb, fupPolicyId: product.fupPolicyId,
        fupState: product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
        priceAtPurchase: product.retailPrice, speedSnapshotDl: product.downloadKbps,
        speedSnapshotUl: product.uploadKbps, activationTime: new Date(),
        expiryTime: new Date(Date.now() + 86400000),
      },
    });
    subscriptionId = subscription.id;
    const responses = await Promise.all([0, 1].map(async () => {
      const response = await fetch(`${BASE}/api/mobile/subscriptions/${subscriptionId}/auto-renew`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ enabled: true }),
      });
      return response.status;
    }));
    const [eventCount, auditCount, final] = await Promise.all([
      db.subscriptionEvent.count({ where: { subscriptionId, event: "AUTO_RENEW_CHANGE" } }),
      db.auditLog.count({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } }),
      db.subscription.findUnique({ where: { id: subscriptionId }, select: { autoRenew: true } }),
    ]);
    check("AX-68", "concurrent auto-renew changes yield one success, one conflict and one event/audit pair",
      responses.filter((status) => status === 200).length === 1
        && responses.filter((status) => status === 409).length === 1
        && eventCount === 1 && auditCount === 1 && final?.autoRenew === true,
      `HTTP=[${responses.join(",")}], events=${eventCount}, audits=${auditCount}, final=${final?.autoRenew}`);
  } catch (error) {
    check("AX-68", "auto-renew transaction concurrency fixture completed", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    if (subscriptionId) {
      await db.subscriptionEvent.deleteMany({ where: { subscriptionId } });
      await db.auditLog.deleteMany({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } });
      await db.subscription.deleteMany({ where: { id: subscriptionId } });
    }
    if (serviceId) {
      await db.auditLog.deleteMany({ where: { action: "SERVICE_CREATE", entityType: "Service", entityId: serviceId } });
      await db.service.deleteMany({ where: { id: serviceId } });
    }
    if (portalUserId) {
      await db.auditLog.deleteMany({
        where: { entityType: "CustomerPortalUser", entityId: portalUserId, action: { in: ["PORTAL_REGISTER", "PORTAL_LOGIN"] } },
      });
      await db.customerSession.deleteMany({ where: { portalUserId } });
      await db.customerPortalUser.deleteMany({ where: { id: portalUserId } });
    }
    if (accountId) {
      await db.wallet.deleteMany({ where: { customerAccountId: accountId } });
      await db.customerAccount.deleteMany({ where: { id: accountId } });
    }
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } });
  }
}


// AX-68: customer auto-renew preference, event and audit must commit atomically.
{
  const email = `auto.renew.atomic.${TS}@heedfx.ng`;
  let accountId = "";
  let customerId = "";
  let portalUserId = "";
  let serviceId = "";
  let subscriptionId = "";
  let productId = "";
  try {
    const reg = await call(null, "POST", "/api/mobile/auth/register", {
      name: `Auto Renew Atomicity Probe ${TS}`, email, password: "auto-renew-pass-9",
    });
    const loginResult = await call(null, "POST", "/api/mobile/auth/login", { email, password: "auto-renew-pass-9" });
    const token = loginResult.json?.data?.token as string | undefined;
    const portalUser = await db.customerPortalUser.findUnique({
      where: { email }, include: { account: { select: { id: true, customerId: true } } },
    });
    accountId = portalUser?.account.id ?? "";
    customerId = portalUser?.account.customerId ?? "";
    portalUserId = portalUser?.id ?? "";
    const product = await db.product.findFirst({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
    productId = product?.id ?? "";
    if (reg.status !== 201 || loginResult.status !== 200 || !token || !portalUser || !product) {
      throw new Error(`fixture setup failed: register=${reg.status}, login=${loginResult.status}, account=${!!accountId}, product=${!!product}`);
    }
    const service = await db.service.create({
      data: {
        code: `HFX-S-AUTO-${TS}`, customerAccountId: accountId, type: "PPPOE",
        name: "Auto-renew atomicity fixture", locationText: "CI fixture",
        nasDeviceId: null, networkIdentity: `auto-renew-${TS}`,
        status: "PENDING_INSTALL", notes: "Temporary auto-renew atomicity fixture",
      },
    });
    serviceId = service.id;
    const subscription = await db.subscription.create({
      data: {
        reference: `HFX-SUB-AUTO-${TS}`, customerAccountId: accountId,
        serviceId, productId, status: "ACTIVE", source: "WALLET", autoRenew: false,
        dataAllowanceMb: product.dataAllowanceMb, fupPolicyId: product.fupPolicyId,
        fupState: product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
        priceAtPurchase: product.retailPrice, speedSnapshotDl: product.downloadKbps,
        speedSnapshotUl: product.uploadKbps, activationTime: new Date(),
        expiryTime: new Date(Date.now() + 86400000),
      },
    });
    subscriptionId = subscription.id;
    const responses = await Promise.all([0, 1].map(async () => {
      const response = await fetch(`${BASE}/api/mobile/subscriptions/${subscriptionId}/auto-renew`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ enabled: true }),
      });
      return response.status;
    }));
    const [eventCount, auditCount, final] = await Promise.all([
      db.subscriptionEvent.count({ where: { subscriptionId, event: "AUTO_RENEW_CHANGE" } }),
      db.auditLog.count({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } }),
      db.subscription.findUnique({ where: { id: subscriptionId }, select: { autoRenew: true } }),
    ]);
    check("AX-68", "concurrent auto-renew changes yield one success, one conflict and one event/audit pair",
      responses.filter((status) => status === 200).length === 1
        && responses.filter((status) => status === 409).length === 1
        && eventCount === 1 && auditCount === 1 && final?.autoRenew === true,
      `HTTP=[${responses.join(",")}], events=${eventCount}, audits=${auditCount}, final=${final?.autoRenew}`);
  } catch (error) {
    check("AX-68", "auto-renew transaction concurrency fixture completed", false,
      error instanceof Error ? error.message : String(error));
  } finally {
    if (subscriptionId) {
      await db.subscriptionEvent.deleteMany({ where: { subscriptionId } });
      await db.auditLog.deleteMany({ where: { action: "AUTO_RENEW_CHANGE", entityType: "Subscription", entityId: subscriptionId } });
      await db.subscription.deleteMany({ where: { id: subscriptionId } });
    }
    if (serviceId) {
      await db.auditLog.deleteMany({ where: { action: "SERVICE_CREATE", entityType: "Service", entityId: serviceId } });
      await db.service.deleteMany({ where: { id: serviceId } });
    }
    if (portalUserId) {
      await db.auditLog.deleteMany({
        where: { entityType: "CustomerPortalUser", entityId: portalUserId, action: { in: ["PORTAL_REGISTER", "PORTAL_LOGIN"] } },
      });
      await db.customerSession.deleteMany({ where: { portalUserId } });
      await db.customerPortalUser.deleteMany({ where: { id: portalUserId } });
    }
    if (accountId) {
      await db.wallet.deleteMany({ where: { customerAccountId: accountId } });
      await db.customerAccount.deleteMany({ where: { id: accountId } });
    }
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } });
  }
}



// ---------------------------------------------------------------- C. voucher engine edges
const ACTOR = SUPER ? { sessionId: "adv-suite", userId: superUser!.id, email: SUPER.email, name: "Adebayo Ogundimu (adv-suite)", role: "SUPER_ADMIN", agentId: null } as any : null;
const agent = await db.agent.findFirst({ where: { code: "AG-001" } });
const vProduct = await db.product.findFirst({ where: { wholesalePrice: { gt: 0 }, status: "ACTIVE" }, orderBy: { wholesalePrice: "asc" } });
if (!ACTOR || !agent || !vProduct) { console.log("missing fixture agent/product"); process.exit(1); }

{
  const bad1 = await expectErr(() => generateBatch({ productId: vProduct.id, quantity: 2.5, actor: ACTOR }), "INVALID_QUANTITY");
  const bad2 = await expectErr(() => agentPurchase({ agentId: agent.id, productId: vProduct.id, quantity: 1.5, actor: ACTOR }), "INVALID_QUANTITY");
  const bad3 = await expectErr(() => agentSellVoucher({ agentId: agent.id, quantity: 0, actor: ACTOR }), "INVALID_QUANTITY");
  check("AX-21", "fractional/zero quantities rejected in batch/purchase/sell", bad1 && bad2 && bad3, "INVALID_QUANTITY x3");
}
{
  const batch = await generateBatch({ productId: vProduct.id, quantity: 1, actor: ACTOR });
  const v = await db.voucher.findUnique({ where: { code: batch.codes[0] } });
  await db.voucher.update({ where: { id: v!.id }, data: { status: "PURCHASED", ownerAgentId: agent.id, expiresAt: new Date(Date.now() - 864e5) } });
  const svcId = (await db.service.findFirst())!.id;
  const blocked = await expectErr(() => redeemVoucher({ code: batch.codes[0], serviceId: svcId, actor: ACTOR }), "EXPIRED_CODE");
  const after = await db.voucher.findUnique({ where: { id: v!.id } });
  const trail = await db.voucherTransaction.findFirst({ where: { voucherId: v!.id, type: "EXPIRED" } });
  check("AX-22", "expired voucher cannot be redeemed (FR-VCH-011)", blocked && after?.status === "EXPIRED" && !!trail,
    `EXPIRED_CODE thrown, status=${after?.status}, trail=${!!trail}`);
  // neutralise
  await db.voucherTransaction.deleteMany({ where: { voucherId: v!.id } });
  await db.voucher.delete({ where: { id: v!.id } });
  await db.voucherBatch.delete({ where: { id: batch.batchId } });
}
{
  const bad = await expectErr(() => agentSellVoucher({ agentId: agent.id, quantity: 1, buyerAccountId: "nonexistent-account", actor: ACTOR }), "BUYER_NOT_FOUND");
  check("AX-23", "sale to nonexistent buyer account rejected", bad, "BUYER_NOT_FOUND");
}
{
  // near-limit spend from a PREVIOUS month window must not block this month's purchase.
  // The CI seed agent has a zero prepaid wallet, so provision only the one-unit
  // test cost and restore the exact wallet/ledger/inventory state in finally.
  const before = { spend: agent.monthlySpendKobo, month: agent.spendMonth };
  const walletBefore = await db.wallet.findUnique({ where: { agentId: agent.id } });
  const wallet = walletBefore ?? await db.wallet.create({ data: { agentId: agent.id } });
  const ledgerBefore = new Set((await db.walletLedger.findMany({ where: { walletId: wallet.id }, select: { id: true } })).map((row) => row.id));
  const inventoryBefore = await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: agent.id, productId: vProduct.id } } });
  const centralVoucherBefore = await db.voucher.findFirst({
    where: { productId: vProduct.id, status: "AVAILABLE", ownerAgentId: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, code: true, wholesaleCost: true, soldAt: true, soldToAccount: true },
  });
  let purchasedCodes: string[] = [];
  try {
    await db.wallet.update({ where: { id: wallet.id }, data: { balance: Math.max(wallet.balance, vProduct.wholesalePrice ?? 0) } });
    await db.agent.update({ where: { id: agent.id }, data: { monthlySpendKobo: 499_999_000, spendMonth: "2000-01" } }); // ₦4,999,990 of the ₦5,000,000 limit (fits INT)
    const res = await agentPurchase({ agentId: agent.id, productId: vProduct.id, quantity: 1, actor: ACTOR });
    purchasedCodes = res.codes;
    const after = await db.agent.findUnique({ where: { id: agent.id } });
    const curMonth = new Date(Date.now() + 60 * 60_000).toISOString().slice(0, 7); // Lagos UTC+1 month boundary
    const resetOk = res.transferred === 1 && after!.spendMonth === curMonth && after!.monthlySpendKobo === (vProduct.wholesalePrice ?? 0);
    check("AX-24", "monthly spend counter resets on month rollover (FR-AGT-007)", resetOk,
      `pre spend ₦${(before.spend / 100).toLocaleString()} (month ${before.month ?? "null"}) -> post ₦${((after!.monthlySpendKobo) / 100).toLocaleString()} (month ${after!.spendMonth})`);
  } finally {
    // Restore exactly the state this probe changed; never assume a pre-funded
    // agent wallet or delete a pre-existing PURCHASED voucher.
    if (purchasedCodes.length) {
      const bought = await db.voucher.findMany({ where: { code: { in: purchasedCodes } }, select: { id: true } });
      const ids = bought.map((row) => row.id);
      await db.voucherTransaction.deleteMany({ where: { voucherId: { in: ids }, type: "PURCHASED_BY_AGENT" } });
      for (const row of bought) {
        if (!centralVoucherBefore || row.id !== centralVoucherBefore.id) {
          throw new Error("AX-24 cleanup could not match the purchased central voucher snapshot");
        }
        await db.voucher.update({
          where: { id: row.id },
          data: {
            status: "AVAILABLE",
            ownerAgent: { disconnect: true },
            wholesaleCost: centralVoucherBefore.wholesaleCost,
            soldAt: centralVoucherBefore.soldAt,
            soldToAccount: centralVoucherBefore.soldToAccount,
          },
        });
      }
    }
    if (inventoryBefore) {
      await db.agentInventory.update({
        where: { id: inventoryBefore.id },
        data: { quantity: inventoryBefore.quantity, wholesaleCostSnapshot: inventoryBefore.wholesaleCostSnapshot },
      });
    } else {
      await db.agentInventory.deleteMany({ where: { agentId: agent.id, productId: vProduct.id } });
    }
    const ledgerAfter = await db.walletLedger.findMany({ where: { walletId: wallet.id }, select: { id: true } });
    const newLedgerIds = ledgerAfter.map((row) => row.id).filter((id) => !ledgerBefore.has(id));
    if (newLedgerIds.length) await db.walletLedger.deleteMany({ where: { id: { in: newLedgerIds } } });
    if (walletBefore) {
      await db.wallet.update({ where: { id: wallet.id }, data: { balance: walletBefore.balance } });
    } else {
      await db.wallet.delete({ where: { id: wallet.id } });
    }
    await db.agent.update({ where: { id: agent.id }, data: { monthlySpendKobo: before.spend, spendMonth: before.month } });
  }
}
{
  const expBatch = await generateBatch({ productId: vProduct.id, quantity: 1, actor: ACTOR });
  await db.voucher.update({ where: { code: expBatch.codes[0] }, data: { expiresAt: new Date(Date.now() - 3600e3) } });
  const report = await runAllProcessors();
  const swept = await db.voucher.findUnique({ where: { code: expBatch.codes[0] } });
  check("AX-25", "processor sweep expires stale vouchers (FR-VCH-011)",
    typeof report.voucherExpiry?.expired === "number" && report.voucherExpiry.expired >= 1 && swept?.status === "EXPIRED",
    `report voucherExpiry=${report.voucherExpiry?.expired}, fixture status=${swept?.status}`);
  await db.voucherTransaction.deleteMany({ where: { voucherId: swept!.id } });
  await db.voucher.delete({ where: { id: swept!.id } });
  await db.voucherBatch.delete({ where: { id: expBatch.batchId } });
}
{
  const r = await call(AGENT, "GET", "/api/vouchers?agentId=other-agent&pageSize=1");
  const mine = await db.voucher.count({ where: { ownerAgentId: agent.id } });
  check("AX-26", "AGENT cannot widen scope via agentId param", r.status === 200 && r.json?.data?.total === mine,
    `total ${r.json?.data?.total} == owned ${mine}`);
}
{
  const big = await call(SUPER, "POST", "/api/vouchers", { action: "GENERATE_BATCH", productId: vProduct.id, quantity: "abc" });
  const over = await call(SUPER, "POST", "/api/vouchers", { action: "GENERATE_BATCH", productId: vProduct.id, quantity: 1001 });
  const neg = await call(FINANCE, "POST", "/api/wallets", { action: "FUND", customerAccountId: (await db.customerAccount.findFirst())!.id, amountNaira: -5 });
  const oversized = await fetch(`${BASE}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "adebayo.ogundimu@heedfx.ng", password: "x".repeat(10000) }),
  });
  const qtyRejected = (s: number) => s === 400 || s === 422; // INVALID_QUANTITY maps VoucherError -> 422
  check("AX-27", "input abuse: NaN qty, over-max qty, negative amount, 10k-char password",
    qtyRejected(big.status) && qtyRejected(over.status) && neg.status === 400 && oversized.status === 401,
    `HTTP ${big.status}/${over.status}/${neg.status}/${oversized.status}`);
}
{
  // AX-28/29: refund guards — a FAILED payment never captured money, and a SUCCESSFUL
  // register without a settlement ledger row is a bookkeeping anomaly: both must be
  // refused (the previous guard admitted FAILED/EXPIRED and minted wallet credit).
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  const failed = await db.payment.create({ data: { reference: `PAY-AX28-${TS}`, status: "FAILED", provider: "MOCK", amount: 100_000, customerAccountId: acct!.id, walletId: acct!.wallet!.id, initiatedAt: new Date(), failureReason: "fixture" } });
  const ghost = await db.payment.create({ data: { reference: `PAY-AX29-${TS}`, status: "SUCCESSFUL", provider: "MOCK", amount: 100_000, customerAccountId: acct!.id, walletId: acct!.wallet!.id, initiatedAt: new Date(), confirmedAt: new Date() } });
  try {
    const r1 = await call(FINANCE, "POST", "/api/payments/refund", { paymentId: failed.id, reason: "adversarial probe", destination: "WALLET", idempotencyKey: `ax28-refund-${TS}` });
    const r2 = await call(FINANCE, "POST", "/api/payments/refund", { paymentId: ghost.id, reason: "adversarial probe", destination: "WALLET", idempotencyKey: `ax29-refund-${TS}` });
    check("AX-28", "refunding a FAILED payment is refused before any wallet credit (INVALID_STATUS)",
      r1.status === 409 && r1.json?.error?.code === "INVALID_STATUS",
      `HTTP ${r1.status} ${JSON.stringify(r1.json?.error ?? "")}`);
    check("AX-29", "refunding a SUCCESSFUL payment without committed funding ledger is refused",
      r2.status === 409 && r2.json?.error?.code === "SETTLEMENT_LEDGER_INTEGRITY",
      `HTTP ${r2.status} ${JSON.stringify(r2.json?.error ?? "")}`);
  } finally {
    await db.payment.delete({ where: { id: failed.id } });
    await db.payment.delete({ where: { id: ghost.id } });
  }
}
{
  // AX-30: OTP verify brute-force wall — the endpoint completes PASSWORD RESETS and
  // previously had NO rate limit and NO attempt counter (full account-takeover path).
  // Two buckets now: per IP+email and per account — the 6th wrong guess inside a
  // minute is RATE_LIMITED (429) before any user lookup.
  const email = `otp.brute.${TS}@heedfx.ng`;
  let got429 = 0, lastStatus = 0;
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`${BASE}/api/mobile/auth/verify`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code: "000000", mode: "password_reset", newPassword: "attacker-pass-1" }),
    });
    lastStatus = r.status;
    if (r.status === 429) got429++;
  }
  check("AX-30", "OTP verify brute force is rate limited per account", got429 >= 1 && lastStatus === 429,
    `${got429} of 8 guesses hit 429 (final HTTP ${lastStatus})`);
}

{
  // AX-32: console confirm of a FAILED payment used to MINT wallet credit
  // (settlePayment had no settleable-status precondition). Console paths never
  // rescue — only the verified webhook may.
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  const declined = await db.payment.create({ data: { reference: `PAY-AX32-${TS}`, status: "FAILED", provider: "MOCK", amount: 50_000, customerAccountId: acct!.id, walletId: acct!.wallet!.id, initiatedAt: new Date(), failureReason: "declined fixture" } });
  try {
    const r = await call(FINANCE, "POST", "/api/payments/confirm", { reference: declined.reference, outcome: "SUCCESSFUL" });
    check("AX-32", "console confirm of a FAILED payment is refused (INVALID_STATUS)", r.status === 400 && r.json?.error?.code === "INVALID_STATUS",
      `HTTP ${r.status} ${JSON.stringify(r.json?.error?.code ?? "")}`);
  } finally {
    await db.payment.delete({ where: { id: declined.id } });
  }
}
{
  // AX-33: the WEBHOOK_ONLY guard used to key on checkoutUrl, so a real
  // Flutterwave payment whose checkout initiation failed (checkoutUrl null)
  // could be settled by the console simulation. ANY FLW payment is webhook-only.
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  const flw = await db.payment.create({ data: { reference: `PAY-AX33-${TS}`, status: "INITIATED", provider: "FLUTTERWAVE", amount: 50_000, customerAccountId: acct!.id, walletId: acct!.wallet!.id, initiatedAt: new Date() } });
  try {
    const r = await call(FINANCE, "POST", "/api/payments/confirm", { reference: flw.reference, outcome: "SUCCESSFUL" });
    check("AX-33", "console confirm of a real Flutterwave payment (no checkoutUrl) is refused (WEBHOOK_ONLY)",
      r.status === 409 && r.json?.error?.code === "WEBHOOK_ONLY", `HTTP ${r.status} ${JSON.stringify(r.json?.error?.code ?? "")}`);
  } finally {
    await db.payment.delete({ where: { id: flw.id } });
  }
}
{
  // AX-34: duplicate requests with the same idempotency key must replay the
  // committed refund without issuing a second wallet credit.
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  const wallet = acct!.wallet!;
  const before = (await db.wallet.findUnique({ where: { id: wallet.id } }))!.balance;
  const paid = await db.payment.create({ data: { reference: `PAY-AX34-${TS}`, status: "SUCCESSFUL", provider: "MOCK", amount: 100_000, customerAccountId: acct!.id, walletId: wallet.id, initiatedAt: new Date(), confirmedAt: new Date() } });
  await db.walletLedger.create({ data: { walletId: wallet.id, direction: "CREDIT", amount: 100_000, balanceAfter: before, type: "FUNDING", reference: `FUND-${paid.reference}`, note: "ax34 fixture" } });
  try {
    const idem = `ax34-refund-${TS}`;
    const r1 = await call(FINANCE, "POST", "/api/payments/refund", { paymentId: paid.id, amountNaira: 500, reason: "double-refund probe", destination: "WALLET", idempotencyKey: idem });
    const r2 = await call(FINANCE, "POST", "/api/payments/refund", { paymentId: paid.id, amountNaira: 500, reason: "double-refund probe", destination: "WALLET", idempotencyKey: idem });
    const after = (await db.wallet.findUnique({ where: { id: wallet.id } }))!.balance;
    const refundRef = r1.json?.data?.refund?.reference;
    const refundRows = refundRef ? await db.walletLedger.count({ where: { reference: `REFUND-${refundRef}` } }) : 0;
    check("AX-34", "same refund idempotency key replays without a second wallet credit",
      r1.status === 201 && r2.status === 200 && r2.json?.data?.deduplicated === true && refundRows === 1 && after - before === 50_000,
      `refund HTTP ${r1.status}, replay HTTP ${r2.status}, REFUND rows ${refundRows}, balance delta ${after - before} kobo`);
  } finally {
    // neutralise: refund row(s), settlement fixture row, payment, wallet balance.
    // The FUND- fixture row is a LEDGER-ONLY artifact (balance never moved when it was
    // created), so the balance correction must be the probe's ACTUAL delta, not the
    // ledger-row sum — decrementing the row sum once drained 100_000 kobo per run.
    const refs = await db.walletLedger.findMany({ where: { OR: [{ reference: `FUND-${paid.reference}` }, { note: { contains: paid.reference } }] } });
    await db.walletLedger.deleteMany({ where: { id: { in: refs.map((r) => r.id) } } });
    const wNow = await db.wallet.findUnique({ where: { id: wallet.id } });
    const drift = (wNow?.balance ?? before) - before;
    if (drift > 0) await db.wallet.update({ where: { id: wallet.id }, data: { balance: { decrement: drift } } });
    else if (drift < 0) await db.wallet.update({ where: { id: wallet.id }, data: { balance: { increment: -drift } } });
    const refundIds = (await db.refund.findMany({ where: { paymentId: paid.id }, select: { id: true } })).map((row) => row.id);
    await db.refundEvent.deleteMany({ where: { refundId: { in: refundIds } } });
    await db.refund.deleteMany({ where: { id: { in: refundIds } } });
    await db.payment.delete({ where: { id: paid.id } });
  }
}
{
  // AX-35: Σ REF-row cap — a legacy timestamped refund row already holding 60%
  // of the capture blocks a refund that would exceed the original amount.
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  const wallet = acct!.wallet!;
  const before = (await db.wallet.findUnique({ where: { id: wallet.id } }))!.balance;
  const paid = await db.payment.create({ data: { reference: `PAY-AX35-${TS}`, status: "SUCCESSFUL", provider: "MOCK", amount: 100_000, refundedAmount: 60_000, customerAccountId: acct!.id, walletId: wallet.id, initiatedAt: new Date(), confirmedAt: new Date() } });
  await db.walletLedger.create({ data: { walletId: wallet.id, direction: "CREDIT", amount: 100_000, balanceAfter: before, type: "FUNDING", reference: `FUND-${paid.reference}`, note: "ax35 fixture" } });
  await db.walletLedger.create({ data: { walletId: wallet.id, direction: "CREDIT", amount: 60_000, balanceAfter: before + 60_000, type: "REFUND", reference: `REF-${paid.reference}-${TS}legacy`, note: "ax35 legacy partial refund" } });
  try {
    const r = await call(FINANCE, "POST", "/api/payments/refund", { paymentId: paid.id, amountNaira: 500, reason: "cap probe", destination: "WALLET", idempotencyKey: `ax35-refund-${TS}` });
    check("AX-35", "refund beyond the remaining captured amount is capped (REFUND_CAP_EXCEEDED)",
      r.status === 409 && r.json?.error?.code === "REFUND_CAP_EXCEEDED",
      `HTTP ${r.status} ${JSON.stringify(r.json?.error ?? "")}`);
  } finally {
    // Fixture rows (FUND-, legacy REF-) never touched the balance and the capped refund
    // was refused, so the true delta is 0 — correct the balance by the ACTUAL delta,
    // never by the deleted row sum (the old math drained 60_000 kobo per run).
    const refs = await db.walletLedger.findMany({ where: { reference: { startsWith: `REF-${paid.reference}` } } });
    const fund = await db.walletLedger.findUnique({ where: { reference: `FUND-${paid.reference}` } });
    await db.walletLedger.deleteMany({ where: { id: { in: [fund?.id, ...refs.map((r) => r.id)].filter(Boolean) as string[] } } });
    const wNow = await db.wallet.findUnique({ where: { id: wallet.id } });
    const drift = (wNow?.balance ?? before) - before;
    if (drift > 0) await db.wallet.update({ where: { id: wallet.id }, data: { balance: { decrement: drift } } });
    else if (drift < 0) await db.wallet.update({ where: { id: wallet.id }, data: { balance: { increment: -drift } } });
    await db.payment.delete({ where: { id: paid.id } });
  }
}
{
  // AX-36: manual wallet credit idempotency — a double-click on POST /api/wallets
  // with the same idempotencyKey credits exactly once (deterministic ledger ref).
  const acct = await db.customerAccount.findFirst({ include: { wallet: true } });
  const wallet = acct!.wallet!;
  const before = (await db.wallet.findUnique({ where: { id: wallet.id } }))!.balance;
  const ref = `FUN-ax36-${TS}`;
  try {
    const r1 = await call(FINANCE, "POST", "/api/wallets", { walletId: wallet.id, amountNaira: 2, type: "FUNDING", idempotencyKey: `ax36-${TS}` });
    const r2 = await call(FINANCE, "POST", "/api/wallets", { walletId: wallet.id, amountNaira: 2, type: "FUNDING", idempotencyKey: `ax36-${TS}` });
    const rows = await db.walletLedger.count({ where: { reference: ref } });
    const after = (await db.wallet.findUnique({ where: { id: wallet.id } }))!.balance;
    check("AX-36", "duplicate wallet credit with same idempotencyKey is an idempotent replay",
      r1.status === 201 && r2.status === 200 && r2.json?.data?.idempotentReplay === true && rows === 1 && after - before === 200,
      `first HTTP ${r1.status}, replay HTTP ${r2.status}, ledger rows ${rows}, delta ${after - before} kobo`);
  } finally {
    const row = await db.walletLedger.findUnique({ where: { reference: ref } });
    if (row) await db.walletLedger.delete({ where: { id: row.id } });
    const wNow = await db.wallet.findUnique({ where: { id: wallet.id } });
    const drift = (wNow?.balance ?? before) - before;
    if (drift > 0) await db.wallet.update({ where: { id: wallet.id }, data: { balance: { decrement: drift } } });
    else if (drift < 0) await db.wallet.update({ where: { id: wallet.id }, data: { balance: { increment: -drift } } });
  }
}

// ---------------------------------------------------------------- F. portal session & payload hardening
let portalToken40 = "";
{
  // AX-37: fund amount cap — a 1e15 naira body previously overflowed the Int
  // kobo column with an unhandled 500; now a clean 422.
  const reg = await call(null, "POST", "/api/mobile/auth/register", {
    name: `Cap Probe ${TS}`, email: `cap.probe.${TS}@heedfx.ng`, password: "cap-pass-77",
  });
  const lr = await call(null, "POST", "/api/mobile/auth/login", { email: `cap.probe.${TS}@heedfx.ng`, password: "cap-pass-77" });
  portalToken40 = lr.json?.data?.token ?? "";
  const r = portalToken40
    ? await fetch(`${BASE}/api/mobile/wallet/fund`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${portalToken40}` },
        body: JSON.stringify({ amountNaira: 2_000_000 }),
      }).then((x) => x.status)
    : 500;
  check("AX-37", "wallet fund above the ₦1,000,000 cap is a clean 422", r === 422 || r === 400, `HTTP ${r}`);
}
{
  // AX-38: register per-EMAIL bucket — client-IP rotation previously defeated the
  // per-IP limit and scripted registration minted unlimited identities.
  const email = `reg.bomb.${TS}@heedfx.ng`;
  let last = 0, got429 = 0;
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${BASE}/api/mobile/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Real-IP": `10.77.${i}.1` },
      body: JSON.stringify({ name: "Reg Bomb", email, password: "reg-bomb-77" }),
    });
    last = r.status;
    if (r.status === 429) got429++;
  }
  check("AX-38", "register is rate limited per account (client-IP-rotation-proof)", got429 >= 1 && last === 429,
    `${got429} of 6 attempts hit 429 (final HTTP ${last})`);
}
{
  // AX-39: password reset per-ACCOUNT bucket — each hit used to OVERWRITE the
  // victim's pending code (reset-bombing channel via spoofable client-IP headers).
  const email = `reset.bomb.${TS}@heedfx.ng`;
  let last = 0, got429 = 0;
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${BASE}/api/mobile/auth/reset`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Real-IP": `10.78.${i}.1` },
      body: JSON.stringify({ email }),
    });
    last = r.status;
    if (r.status === 429) got429++;
  }
  check("AX-39", "password reset is rate limited per account (client-IP-rotation-proof)", got429 >= 1 && last === 429,
    `${got429} of 5 attempts hit 429 (final HTTP ${last})`);
}
{
  // AX-40: password reset revokes every live customer session — a stolen
  // session previously survived the credential change (14-day sessions).
  const email = `reset.revoke.${TS}@heedfx.ng`;
  const reg = await call(null, "POST", "/api/mobile/auth/register", { name: "Revoke Probe", email, password: "old-pass-77" });
  const registrationCode = reg.json?.data?.devVerificationCode;
  const registrationVerify = registrationCode
    ? await call(null, "POST", "/api/mobile/auth/verify", { email, code: registrationCode })
    : { status: 0, json: null };
  const lr = await call(null, "POST", "/api/mobile/auth/login", { email, password: "old-pass-77" });
  const tokenA = lr.json?.data?.token ?? "";
  const resetReq = await fetch(`${BASE}/api/mobile/auth/reset`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Real-IP": "10.93.0.40" },
    body: JSON.stringify({ email }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  const code = resetReq.json?.data?.devVerificationCode;
  let verifyOk = 0, oldSessionStatus = 0;
  if (code && tokenA) {
    const vr = await fetch(`${BASE}/api/mobile/auth/verify`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code, mode: "password_reset", newPassword: "new-pass-77" }),
    });
    verifyOk = vr.status;
    const home = await fetch(`${BASE}/api/mobile/home`, { headers: { Authorization: `Bearer ${tokenA}` } });
    oldSessionStatus = home.status;
  }
  const probeUser = await db.customerPortalUser.findUnique({ where: { email }, include: { account: { select: { id: true, customerId: true } } } });
  if (probeUser) {
    await db.customerSession.deleteMany({ where: { portalUserId: probeUser.id } });
    await db.customerPortalUser.delete({ where: { id: probeUser.id } });
    await db.wallet.deleteMany({ where: { customerAccountId: probeUser.account.id } });
    await db.customerAccount.delete({ where: { id: probeUser.account.id } });
    await db.customer.delete({ where: { id: probeUser.account.customerId } });
  }
  check("AX-40", "password reset revokes all live sessions (old token dead)",
    reg.status === 201 && registrationVerify.status === 200 && lr.status === 200 && !!tokenA && !!code && verifyOk === 200 && oldSessionStatus === 401,
    `register ${reg.status}, contact verify ${registrationVerify.status}, login ${lr.status}, reset ${resetReq.status} code=${!!code}, reset verify ${verifyOk}, old-token /home HTTP ${oldSessionStatus}`);
}
{
  // AX-41: notifications POST with an abusive ids payload — a multi-megabyte
  // array with non-string elements previously produced giant SQL IN + 500s.
  const abusive = Array.from({ length: 5000 }, (_, i) => (i % 7 === 0 ? { evil: i } : `id-${i}`));
  const r = portalToken40
    ? await fetch(`${BASE}/api/mobile/notifications`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${portalToken40}` },
        body: JSON.stringify({ ids: abusive }),
      }).then(async (x) => ({ status: x.status, body: await x.text() }))
    : { status: 500, body: "" };
  check("AX-41", "5000-element abusive ids array is capped and answered 200 (no 500)",
    r.status === 200 && JSON.stringify(JSON.parse(r.body)).includes("markedRead"),
    `HTTP ${r.status} body ${r.body.slice(0, 60)}`);
}
{
  // AX-42: AGENT product projection — no wholesale prices, no internal counters,
  // ACTIVE plans only (the full commercial catalogue used to leak).
  const r = await call(AGENT, "GET", "/api/products");
  const rows = r.json?.data?.products ?? [];
  const leaks = rows.filter((p: any) => p.wholesaleNaira !== null || p.activeSubs !== 0 || p.vouchersIssued !== 0);
  const inactive = rows.filter((p: any) => p.status !== "ACTIVE");
  check("AX-42", "AGENT catalogue projection: retail-only, ACTIVE-only, counters hidden",
    r.status === 200 && rows.length > 0 && leaks.length === 0 && inactive.length === 0,
    `${rows.length} plans, ${leaks.length} leaks, ${inactive.length} non-ACTIVE`);
}

// ---------------------------------------------------------------- G. AAA: reject oracle, NAS binding, counter clamp
{
  const secret = process.env.RADIUS_REST_SECRET ?? "";
  const authHeaders = { "Content-Type": "application/json", "X-RADIUS-SECRET": secret };
  // self-healing: remove leftovers from any previously crashed run of this section
  {
    const staleProducts = await db.product.findMany({ where: { code: { startsWith: "AXPRD-" } }, select: { id: true } });
    const staleSubs = await db.subscription.findMany({ where: { reference: { startsWith: "SUB-AX" } }, select: { id: true } });
    const staleServices = await db.service.findMany({ where: { code: { startsWith: "HFX-S-AX" } }, select: { id: true, customerAccountId: true } });
    for (const s of staleSubs) {
      const sessions = await db.radiusSession.findMany({ where: { subscriptionId: s.id }, select: { id: true } });
      await db.radiusAccounting.deleteMany({ where: { sessionId: { in: sessions.map((x) => x.id) } } });
      await db.radiusSession.deleteMany({ where: { subscriptionId: s.id } });
      await db.enforcementLog.deleteMany({ where: { subscriptionId: s.id } });
      await db.fUPCounter.deleteMany({ where: { subscriptionId: s.id } }).catch(() => { });
      await db.subscription.delete({ where: { id: s.id } }).catch(() => { });
    }
    for (const s of staleServices) {
      const sessions = await db.radiusSession.findMany({ where: { serviceId: s.id }, select: { id: true } });
      await db.radiusAccounting.deleteMany({ where: { sessionId: { in: sessions.map((x) => x.id) } } });
      await db.radiusSession.deleteMany({ where: { serviceId: s.id } });
      await db.service.delete({ where: { id: s.id } }).catch(() => { });
      // ledger rows of probe wallets must go BEFORE the wallet delete (FK order); the old
      // `walletId: s.customerAccountId` predicate could never match (cuid namespaces differ).
      await db.walletLedger.deleteMany({ where: { wallet: { account: { customer: { code: { startsWith: "HFX-C-AX" } } } } } }).catch(() => { });
    }
    await db.wallet.deleteMany({ where: { account: { customer: { code: { startsWith: "HFX-C-AX" } } } } }).catch(() => { });
    await db.customerAccount.deleteMany({ where: { accountNumber: { startsWith: "HFX-A-AX" } } }).catch(() => { });
    await db.customer.deleteMany({ where: { code: { startsWith: "HFX-C-AX" } } }).catch(() => { });
    await db.nASDevice.deleteMany({ where: { code: { startsWith: "ax-nas-" } } }).catch(() => { });
    await db.product.deleteMany({ where: { id: { in: staleProducts.map((p) => p.id) } } }).catch(() => { });
  }
  // fixtures: customer -> account -> wallet -> NAS bound + NAS decoy -> service -> subscription
  const cust = await db.customer.create({ data: { code: `HFX-C-AX${TS.slice(-4)}`, name: "AAA Probe", type: "RESIDENTIAL", email: `aaa.probe.${TS}@heedfx.test` } });
  const account = await db.customerAccount.create({ data: { accountNumber: `HFX-A-AX${TS.slice(-4)}`, customerId: cust.id } });
  const wallet = await db.wallet.create({ data: { customerAccountId: account.id } });
  const nasBound = await db.nASDevice.create({ data: { code: `ax-nas-bound-${TS}`, name: "AAA bound NAS", vendor: "OTHER", ipAddress: "192.0.2.10", site: "LAB", status: "ONLINE" } });
  const nasDecoy = await db.nASDevice.create({ data: { code: `ax-nas-decoy-${TS}`, name: "AAA decoy NAS", vendor: "OTHER", ipAddress: "192.0.2.11", site: "LAB", status: "ONLINE" } });
  const service = await db.service.create({ data: { code: `HFX-S-AX${TS.slice(-4)}`, customerAccountId: account.id, name: "AAA probe line", locationText: "LAB", type: "PPPOE", status: "ACTIVE", nasDeviceId: nasBound.id, networkIdentity: `ax-probe-${TS}`, radiusSecret: "radius-pw-9" } });
  const product = await db.product.create({ data: { code: `AXPRD-${TS.slice(-6)}`, name: "AAA probe plan", category: "FIXED_DATA", retailPrice: 0, status: "ACTIVE", downloadKbps: 10240, uploadKbps: 5120, validityDays: 30 } });
  const sub = await db.subscription.create({ data: { reference: `SUB-AX${TS.slice(-6)}`, customerAccountId: account.id, productId: product.id, serviceId: service.id, status: "ACTIVE", activationTime: new Date(), expiryTime: new Date(Date.now() + 30 * 864e5), priceAtPurchase: 0, dataAllowanceMb: 10240, dataUsedMb: 0, autoRenew: false } });
  try {
    // AX-43: NAS binding — correct credentials replayed from a DIFFERENT known NAS rejected
    const wrongNas = await fetch(`${BASE}/api/aaa/radius/authorize`, {
      method: "POST", headers: { ...authHeaders, "X-Forwarded-For": "10.90.0.1" },
      body: JSON.stringify({ userName: service.networkIdentity, password: "radius-pw-9", nasIdentifier: nasDecoy.code, radiusSourceIp: nasDecoy.ipAddress }),
    }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    const auditRow = await db.auditLog.findFirst({ where: { action: "RADIUS_AUTH_REJECT", afterJson: { contains: "NAS_MISMATCH" }, createdAt: { gte: new Date(Date.now() - 60_000) } } });
    // AX-44: generic reject body — no SERVICE_*/VOUCHER_* oracle in the HTTP response
    const suspendedProbe = await fetch(`${BASE}/api/aaa/radius/authorize`, {
      method: "POST", headers: { ...authHeaders, "X-Forwarded-For": "10.90.0.2" },
      body: JSON.stringify({ userName: "ax-unknown-user", password: "x", nasIdentifier: nasBound.code }),
    }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    check("AX-43", "credentials replayed from a different known NAS are rejected (NAS_MISMATCH)",
      wrongNas.status === 401 && !!auditRow,
      `HTTP ${wrongNas.status}, audit row ${auditRow ? "present" : "missing"}`);
    check("AX-44", "reject responses are generic (no subscriber/voucher status oracle)",
      suspendedProbe.status === 401 && suspendedProbe.json?.error === "REJECT" && !JSON.stringify(suspendedProbe.json).match(/SERVICE_|VOUCHER_|CUSTOMER_|UNKNOWN/),
      `HTTP ${suspendedProbe.status}, body error=${JSON.stringify(suspendedProbe.json?.error)}`);
    // AX-45: a secret-holder must not inflate usage by submitting impossible
    // Acct-Input-Gigawords. Reject the entire snapshot before session/usage mutation.
    const start = await fetch(`${BASE}/api/aaa/radius/accounting`, {
      method: "POST", headers: { ...authHeaders, "X-Forwarded-For": "10.90.0.3" },
      body: JSON.stringify({ statusType: "START", sessionKey: `ax-sess-${TS}`, userName: service.networkIdentity, nasIdentifier: nasBound.code, radiusSourceIp: nasBound.ipAddress, inputOctets: 1000, outputOctets: 1000, sessionTimeSec: 5 }),
    }).then((x) => x.status);
    const beforeInflation = await db.subscription.findUnique({ where: { id: sub.id }, select: { dataUsedMb: true } });
    const inflated = await fetch(`${BASE}/api/aaa/radius/accounting`, {
      method: "POST", headers: { ...authHeaders, "X-Forwarded-For": "10.90.0.3" },
      body: JSON.stringify({ statusType: "INTERIM", sessionKey: `ax-sess-${TS}`, userName: service.networkIdentity, nasIdentifier: nasBound.code, radiusSourceIp: nasBound.ipAddress, inputGigawords: 2000000000, inputOctets: 0, outputGigawords: 0, outputOctets: 0, sessionTimeSec: 60 }),
    }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    const after = await db.subscription.findUnique({ where: { id: sub.id }, select: { dataUsedMb: true } });
    const sessionAfterInflation = await db.radiusSession.findUnique({
      where: { sessionKey: `ax-sess-${TS}` }, select: { inputOctetsMb: true, outputOctetsMb: true },
    });
    const accountingRowsAfterInflation = await db.radiusAccounting.count({
      where: { session: { sessionKey: `ax-sess-${TS}` } },
    });
    check("AX-45", "implausible gigaword inflation is rejected without charging or mutating the session",
      start === 200 && inflated.status === 200 && inflated.json?.processed === false &&
        inflated.json?.anomaly === "COUNTER_IMPLAUSIBLE" &&
        after?.dataUsedMb === beforeInflation?.dataUsedMb &&
        sessionAfterInflation?.inputOctetsMb === 0.001 &&
        sessionAfterInflation?.outputOctetsMb === 0.001 && accountingRowsAfterInflation === 1,
      `START HTTP ${start}, inflated HTTP ${inflated.status}, anomaly ${inflated.json?.anomaly}, usage ${beforeInflation?.dataUsedMb}/${after?.dataUsedMb}, session ${JSON.stringify(sessionAfterInflation)}, accounting rows ${accountingRowsAfterInflation}`);
    const invalidCounter = await fetch(`${BASE}/api/aaa/radius/accounting`, {
      method: "POST", headers: { ...authHeaders, "X-Forwarded-For": "10.90.0.3" },
      body: JSON.stringify({ statusType: "INTERIM", sessionKey: `ax-sess-${TS}`, userName: service.networkIdentity,
        nasIdentifier: nasBound.code, radiusSourceIp: nasBound.ipAddress, inputOctets: 4294967296, outputOctets: 1000, sessionTimeSec: 61 }),
    }).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    const afterInvalidCounter = await db.subscription.findUnique({ where: { id: sub.id }, select: { dataUsedMb: true } });
    check("AX-63", "out-of-range unsigned RADIUS counters are rejected without mutating usage",
      invalidCounter.status === 400 && invalidCounter.json?.error === "COUNTER_INVALID" &&
        afterInvalidCounter?.dataUsedMb === beforeInflation?.dataUsedMb,
      `HTTP ${invalidCounter.status}, anomaly ${invalidCounter.json?.anomaly}, usage before/after ${beforeInflation?.dataUsedMb}/${afterInvalidCounter?.dataUsedMb}`);
  } finally {
    // neutralise the AAA fixture chain
    const sessions = await db.radiusSession.findMany({ where: { serviceId: service.id } });
    await db.radiusAccounting.deleteMany({ where: { sessionId: { in: sessions.map((s) => s.id) } } });
    await db.radiusSession.deleteMany({ where: { serviceId: service.id } });
    await db.enforcementLog.deleteMany({ where: { subscriptionId: sub.id } });
    await db.fUPCounter.deleteMany({ where: { subscriptionId: sub.id } }).catch(() => { });
    await db.subscription.delete({ where: { id: sub.id } }).catch(() => { });
    await db.service.delete({ where: { id: service.id } }).catch(() => { });
    await db.product.delete({ where: { id: product.id } }).catch(() => { });
    await db.walletLedger.deleteMany({ where: { walletId: wallet.id } });
    await db.wallet.delete({ where: { id: wallet.id } }).catch(() => { });
    await db.customerAccount.delete({ where: { id: account.id } }).catch(() => { });
    await db.customer.delete({ where: { id: cust.id } }).catch(() => { });
    await db.nASDevice.delete({ where: { id: nasBound.id } }).catch(() => { });
    await db.nASDevice.delete({ where: { id: nasDecoy.id } }).catch(() => { });
  }
}
{
  // AX-46: shared-secret brute-force gate — invalid secret attempts accumulate
  // (per-IP + global) and are refused before the comparison once exhausted.
  let last = 0, got429 = 0;
  for (let i = 0; i < 14; i++) {
    const r = await fetch(`${BASE}/api/aaa/radius/authorize`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-RADIUS-SECRET": `wrong-guess-${TS}-${i}`, "X-Forwarded-For": "10.91.0.1" },
      body: JSON.stringify({ userName: "x", password: "x" }),
    });
    last = r.status;
    if (r.status === 429) got429++;
  }
  check("AX-46", "RADIUS secret brute force throttled after repeated failures", got429 >= 1 && last === 429,
    `${got429} of 14 bad-secret attempts hit 429 (final HTTP ${last})`);
}

{
  // ----------------------------------------------------------------
  // BR-042 Stage-8 — advertising full delivery scope, HTTP layer:
  //   AX-48  four-eyes campaign approval: the creator can never approve or
  //          go-live their own campaign; PENDING_APPROVAL never serves.
  //   AX-49  consent gate + serve authn: no token -> 401; no consent ->
  //          CONSENT_REQUIRED; zero impressions without consent.
  //   AX-50  consented serving: matched ad is returned, serve never
  //          self-counts, the pixel counts exactly once, targeting gates
  //          viewers at the HTTP layer, opt-out revokes serving instantly.
  // The shared fixture wallet is never touched by ad probes.
  // ----------------------------------------------------------------
  const { getServable } = await import("../../src/lib/ad-serving");
  const adv = await call(MARKETING, "POST", "/api/advertising", { action: "CREATE_ADVERTISER", name: `AX Adv ${TS}` });
  const advId = adv.json?.data?.advertiser?.id;
  await call(MARKETING, "POST", "/api/advertising", { action: "UPDATE_ADVERTISER", advertiserId: advId, status: "ACTIVE" });
  const campRes = await call(MARKETING, "POST", "/api/advertising", {
    action: "CREATE_CAMPAIGN", advertiserId: advId, name: `AX Untargeted ${TS}`,
    pricingModel: "CPC", cpcNaira: 2, budgetNaira: 10,
    startsAt: new Date(Date.now() - 864e5).toISOString(), endsAt: new Date(Date.now() + 30 * 864e5).toISOString(),
  });
  const campId = campRes.json?.data?.campaign?.id;
  const placeRes = await call(MARKETING, "POST", "/api/advertising", {
    action: "CREATE_PLACEMENT", campaignId: campId, name: `AX App Tile ${TS}`, surface: "CUSTOMER_APP",
    creativeTitle: "AX Weekend Boost", creativeBody: "Double speed all weekend.",
  });
  const placementId = placeRes.json?.data?.placement?.id;

  // AX-48: four-eyes over HTTP
  const beforeServable = await getServable(placementId, new Date(), "IMPRESSION");
  const shortcut = await call(MARKETING, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: campId, status: "LIVE" });
  const selfApprove = await call(MARKETING, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: campId, status: "APPROVED" });
  const secondApprove = await call(SUPER, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: campId, status: "APPROVED" });
  const placementApprove = await call(SUPER, "POST", "/api/advertising", { action: "SET_PLACEMENT_STATUS", placementId, status: "ACTIVE" });
  const goLive = await call(SUPER, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: campId, status: "LIVE" });
  check("AX-48", "four-eyes: creator cannot approve/go-live; campaign and placement require independent approval",
    !beforeServable && shortcut.status === 400 && selfApprove.status === 409 && String(selfApprove.json?.error?.message ?? "").includes("SELF_APPROVAL_FORBIDDEN") && secondApprove.status === 200 && placementApprove.status === 200 && goLive.status === 200,
    `campaign approve HTTP ${secondApprove.status}, placement approve HTTP ${placementApprove.status}, go-live HTTP ${goLive.status}; creator self-approval HTTP ${selfApprove.status}`);

  // customer portal session (separate credential space from staff)
  async function mobileLogin(): Promise<string> {
    const res = await fetch(`${BASE}/api/mobile/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "demo.customer@heedfx.test", password: "demo-pass-2026", deviceLabel: "verify-adversarial" }),
    });
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    if (res.status !== 200 || !cookie) console.log(`      mobile demo login diagnostic: HTTP ${res.status} ${JSON.stringify(await res.json().catch(() => null))}`);
    return cookie;
  }
  const custCookie = await mobileLogin();
  const portal = await db.customerPortalUser.findUnique({ where: { email: "demo.customer@heedfx.test" } });
  const entryConsent = (await db.customerAccount.findUnique({ where: { id: portal!.customerAccountId } }))!.adConsent;

  // AX-49: serve authn + consent gate (consent forced OFF first; entry restored later)
  const unauthServe = await call(null, "GET", "/api/ads/serve");
  const unauthConsent = await call(null, "PATCH", "/api/mobile/ad-consent", { adConsent: false }); // unauth revocation attempt
  await fetch(`${BASE}/api/mobile/ad-consent`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: custCookie }, body: JSON.stringify({ adConsent: false }) });
  const noConsentServe = await call(null, "GET", "/api/ads/serve", undefined, custCookie);
  const impRow0 = await db.adImpression.count({ where: { placementId: placementId } });
  const counter0 = (await db.advertisementPlacement.findUnique({ where: { id: placementId } }))!.impressions;
  check("AX-49", "serve: unauthenticated 401 (also on consent endpoint); consent-off CONSENT_REQUIRED; zero impressions without consent",
    unauthServe.status === 401 && unauthConsent.status === 401 && noConsentServe.status === 200 && noConsentServe.json?.data?.ad === null && noConsentServe.json?.data?.reason === "CONSENT_REQUIRED" && counter0 === 0 && impRow0 === 0,
    `unauth serve HTTP ${unauthServe.status}, unauth consent HTTP ${unauthConsent.status}, consented=false -> ${noConsentServe.json?.data?.reason}, placement counter ${counter0}, event rows ${impRow0}`);

  // AX-50: consented serving + pixel counting + targeting gate + opt-out
  // isolate the HTTP check from unrelated servable candidates (defensive: seed
  // campaigns enter their windows later — pause any other LIVE candidates now)
  const otherCandidates = await db.advertisementPlacement.findMany({
    where: { surface: "CUSTOMER_APP", status: "ACTIVE", campaignId: { not: campId }, campaign: { status: "LIVE" } },
    select: { id: true },
  });
  await db.advertisementPlacement.updateMany({ where: { id: { in: otherCandidates.map((p) => p.id) } }, data: { status: "PAUSED" } });
  await fetch(`${BASE}/api/mobile/ad-consent`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: custCookie }, body: JSON.stringify({ adConsent: true }) });
  const serve1 = await call(null, "GET", "/api/ads/serve", undefined, custCookie);
  const servedId = serve1.json?.data?.ad?.placementId ?? "";
  const counterAfterServe = servedId ? ((await db.advertisementPlacement.findUnique({ where: { id: servedId } }))?.impressions ?? -1) : -1;
  const pixel = await fetch(`${BASE}/api/ads/${servedId}`, { headers: { Cookie: custCookie, "X-Real-IP": "10.87.0.1" } });
  const counterAfterPixel = servedId ? ((await db.advertisementPlacement.findUnique({ where: { id: servedId } }))?.impressions ?? -1) : -1;
  const pixelEvt = servedId ? await db.adImpression.findFirst({ where: { placementId: servedId }, orderBy: { createdAt: "desc" } }) : null;
  // targeting gate: only a HOTSPOT-targeted campaign stays LIVE; viewer is RESIDENTIAL
  const camp2Res = await call(MARKETING, "POST", "/api/advertising", {
    action: "CREATE_CAMPAIGN", advertiserId: advId, name: `AX Hotspot ${TS}`,
    pricingModel: "CPC", cpcNaira: 1, budgetNaira: 10,
    startsAt: new Date(Date.now() - 864e5).toISOString(), targeting: { customerTypes: ["HOTSPOT"] },
  });
  const camp2Id = camp2Res.json?.data?.campaign?.id;
  const camp2PlacementRes = await call(MARKETING, "POST", "/api/advertising", { action: "CREATE_PLACEMENT", campaignId: camp2Id, name: `AX Hotspot Tile ${TS}`, surface: "CUSTOMER_APP", creativeTitle: "Hotspot only" });
  const camp2PlacementId = camp2PlacementRes.json?.data?.placement?.id;
  await call(SUPER, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: camp2Id, status: "APPROVED" });
  await call(SUPER, "POST", "/api/advertising", { action: "SET_PLACEMENT_STATUS", placementId: camp2PlacementId, status: "ACTIVE" });
  await call(SUPER, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: camp2Id, status: "LIVE" });
  await call(SUPER, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: campId, status: "PAUSED" });
  const targetedServe = await call(null, "GET", "/api/ads/serve", undefined, custCookie);
  await call(SUPER, "POST", "/api/advertising", { action: "SET_STATUS", campaignId: campId, status: "LIVE" });
  const serveAgain = await call(null, "GET", "/api/ads/serve", undefined, custCookie);
  // opt-out revokes instantly
  await fetch(`${BASE}/api/mobile/ad-consent`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: custCookie }, body: JSON.stringify({ adConsent: false }) });
  const optedOutServe = await call(null, "GET", "/api/ads/serve", undefined, custCookie);
  await db.advertisementPlacement.updateMany({ where: { id: { in: otherCandidates.map((p) => p.id) } }, data: { status: "ACTIVE" } });
  const matchedTargeting = targetedServe.json?.data?.reason === "NO_CAMPAIGN";
  check("AX-50", "consented serving: ad returned, serve never self-counts, pixel counts once, targeting gates viewers, opt-out revokes instantly",
    serve1.status === 200 && !!serve1.json?.data?.ad && servedId === placementId && counterAfterServe === 0 && pixel.status === 200 && counterAfterPixel === 1 && !!pixelEvt && /^[0-9a-f]{16}$/.test(pixelEvt.viewerHash) && matchedTargeting && !!serveAgain.json?.data?.ad && optedOutServe.json?.data?.reason === "CONSENT_REQUIRED",
    `serve HTTP ${serve1.status} ad=${servedId.slice(0, 6)}…, counter after serve ${counterAfterServe}, after pixel ${counterAfterPixel} (16-hex hash), HOTSPOT-targeted campaign -> ${targetedServe.json?.data?.reason} for a RESIDENTIAL viewer, opt-out -> ${optedOutServe.json?.data?.reason}`);

  // neutralise the BR-042 fixtures (FK order: events -> placements -> campaigns -> advertiser)
  await db.adImpression.deleteMany({ where: { campaignId: { in: [campId, camp2Id] } } });
  await db.adClickEvent.deleteMany({ where: { campaignId: { in: [campId, camp2Id] } } });
  await db.advertisementPlacement.deleteMany({ where: { campaignId: { in: [campId, camp2Id] } } });
  await db.advertisingCampaign.deleteMany({ where: { advertiserId: advId } });
  await db.advertiser.delete({ where: { id: advId } }).catch(() => { });
  // restore the customer's entry consent state (probes flip it twice)
  await db.customerAccount.update({ where: { id: portal!.customerAccountId }, data: { adConsent: entryConsent, adConsentAt: new Date() } });
}

{
  // ======================================================================
  // Stage 3 trade-path probes (AX-51..56) — BR-012/BR-016 go-live over HTTP.
  // The agent session (AG-001) is the adversarial actor; fixtures are funds and
  // stock created for AG-001 and neutralised below (delta-compensated wallet).
  const ag001Wallet = await db.wallet.findUnique({ where: { agentId: agent.id } });
  if (!ag001Wallet) { console.log("FATAL: AG-001 prepaid wallet missing (run scripts/dev/seed-agent-wallets.ts)"); process.exit(1); }
  const agWalletEntry = ag001Wallet.balance;
  const agLedgerRefs: string[] = [];
  const ag1 = (await db.agent.findUnique({ where: { id: agent.id } }))!;
  const other = await db.agent.findFirst({ where: { code: "AG-002" } });
  const pending = await db.agent.findFirst({ where: { code: "AG-003" } });

  // AX-51: cross-agent purchase/sell walls — the AGENT session can only ever
  // transact for its own agentId (BR-016), even with a forged body. Both paths
  // are refusal-only (403 before any mutation, AG-002 untouched).
  {
    const otherWalletBefore = await db.wallet.findUnique({ where: { agentId: other!.id } });
    const p1 = await call(AGENT, "POST", "/api/vouchers", { action: "AGENT_PURCHASE", agentId: other!.id, productId: vProduct.id, quantity: 1 });
    const s1 = await call(AGENT, "POST", "/api/vouchers", { action: "AGENT_SELL", agentId: other!.id, quantity: 1 });
    const otherWalletAfter = await db.wallet.findUnique({ where: { agentId: other!.id } });
    check("AX-51", "AGENT cannot purchase or sell for another agent over HTTP (BR-016)",
      p1.status === 403 && s1.status === 403 && otherWalletAfter?.balance === otherWalletBefore?.balance,
      `AGENT->AG-002 purchase HTTP ${p1.status}, sale HTTP ${s1.status}; AG-002 float unchanged at ₦${((otherWalletAfter?.balance ?? 0) / 100).toLocaleString()} (refusal before any mutation)`);
    // neutralise nothing: both paths are refusal-only
  }

  // AX-52: agents stay out of central-inventory operations — REDEEM and
  // GENERATE_BATCH require staff permissions the AGENT role does not hold.
  {
    const svcId = (await db.service.findFirst())!.id;
    const rd = await call(AGENT, "POST", "/api/vouchers", { action: "REDEEM", code: "HFXV-00-00-00", serviceId: svcId });
    const gen = await call(AGENT, "POST", "/api/vouchers", { action: "GENERATE_BATCH", productId: vProduct.id, quantity: 1 });
    check("AX-52", "AGENT cannot redeem or generate central batches (vouchers.redeem/generate denied)",
      rd.status === 403 && gen.status === 403,
      `REDEEM HTTP ${rd.status}, GENERATE_BATCH HTTP ${gen.status} — redemption stays staff/customer-side per the SRS lifecycle`);
  }

  // AX-53: masking + metadata walls — agent listings never carry full codes and
  // never expose central batch metadata (BR-013/BR-016/BR-041). The assertion
  // targets the batch the agent ACTUALLY received units from (stock claims are
  // FIFO across the product, so a fresh fixture batch may not be the source).
  {
    const t0 = new Date();
    await agentPurchase({ agentId: agent.id, productId: vProduct.id, quantity: 2, actor: ACTOR });
    const claimed = await db.voucher.findMany({ where: { ownerAgentId: agent.id, status: "PURCHASED", updatedAt: { gte: t0 } } });
    const realCodes = claimed.map((v) => v.code);
    const owningBatchId = claimed[0]?.batchId ?? "";
    const ownedInBatch = await db.voucher.count({ where: { batchId: owningBatchId, ownerAgentId: agent.id } });
    const list = await call(AGENT, "GET", "/api/vouchers?status=ALL&pageSize=100");
    const listCodes: string[] = (list.json?.data?.vouchers ?? []).map((v: { code: string }) => v.code);
    const leaked = realCodes.filter((c) => listCodes.includes(c));
    const batchRow = (list.json?.data?.batches ?? []).find((b: { id: string }) => b.id === owningBatchId);
    const inv = await call(AGENT, "GET", "/api/vouchers/inventory?pageSize=100");
    const invCodes: string[] = (inv.json?.data?.codes ?? []).map((v: { code: string }) => v.code);
    const invLeak = realCodes.filter((c) => invCodes.includes(c));
    check("AX-53", "agent list/inventory responses mask codes; batch metadata is owned-only (BR-016)",
      list.status === 200 && leaked.length === 0 && invLeak.length === 0 && !!batchRow && batchRow.createdBy === "—" && batchRow.quantity === ownedInBatch && listCodes.every((c: string) => c.endsWith("\u2022\u2022\u2022\u2022\u2022\u2022")),
      `0 of ${realCodes.length} full codes leaked across list+inventory (every returned code ends with masked tail); own-batch ${batchRow?.batchCode} shows quantity ${batchRow?.quantity} == owned ${ownedInBatch}, createdBy "${batchRow?.createdBy}" (central creator hidden)`);
    // neutralise: drop the claimed units (stock back to nothing), restore the
    // accumulator; the fresh-but-unclaimed batch units are also removed.
    for (const v of claimed) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: v.id, type: "PURCHASED_BY_AGENT" } });
      await db.voucher.delete({ where: { id: v.id } });
    }
    const fixtureUnits = await db.voucher.findMany({ where: { productId: vProduct.id, status: "AVAILABLE", ownerAgentId: null, createdAt: { gte: t0 } } });
    for (const v of fixtureUnits) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: v.id, type: "GENERATED" } });
      await db.voucher.delete({ where: { id: v.id } });
    }
    await db.voucherBatch.deleteMany({ where: { createdAt: { gte: t0 }, vouchers: { none: {} } } }).catch(() => { });
    const invRow = await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: agent.id, productId: vProduct.id } } });
    if (invRow) await db.agentInventory.update({ where: { id: invRow.id }, data: { quantity: Math.max(0, invRow.quantity - claimed.length) } });
    await db.agent.update({ where: { id: agent.id }, data: { monthlySpendKobo: Math.max(0, ag1.monthlySpendKobo) } });
    ag1.monthlySpendKobo = (await db.agent.findUnique({ where: { id: agent.id } }))!.monthlySpendKobo;
  }

  // AX-54: status + stock walls — a PENDING agent cannot buy (TRD 8.4 agent
  // status validation); over-demanding purchases transfer NOTHING atomically.
  {
    const spendBefore = (await db.agent.findUnique({ where: { id: agent.id } }))!.monthlySpendKobo;
    const rPending = await call(SUPER, "POST", "/api/vouchers", { action: "AGENT_PURCHASE", agentId: pending!.id, productId: vProduct.id, quantity: 1 });
    const avail = await db.voucher.count({ where: { productId: vProduct.id, status: "AVAILABLE", ownerAgentId: null } });
    const rBig = await call(SUPER, "POST", "/api/vouchers", { action: "AGENT_PURCHASE", agentId: agent.id, productId: vProduct.id, quantity: avail + 500 });
    const spendAfter = (await db.agent.findUnique({ where: { id: agent.id } }))!.monthlySpendKobo;
    check("AX-54", "PENDING agent purchase blocked; over-demand purchase transfers nothing (atomic)",
      rPending.status === 422 && String(rPending.json?.error?.code ?? "").includes("AGENT_INACTIVE") && rBig.status === 422 && String(rBig.json?.error?.code ?? "").includes("INSUFFICIENT_STOCK") && spendAfter === spendBefore,
      `AG-003 (PENDING) -> HTTP ${rPending.status} AGENT_INACTIVE; request for ${avail + 500} units with ${avail} available -> HTTP ${rBig.status} INSUFFICIENT_STOCK; accumulator ${spendBefore}->${spendAfter} unchanged`);
  }

  // AX-55: concurrent purchase race over HTTP — 3 parallel buyers against a
  // DEDICATED product with exactly 2 units of stock (wallet funded for all three,
  // so the loser must lose on STOCK, not money): exactly 2 transfers land on
  // distinct units, wallet debit == accumulator delta == inventory delta, no
  // oversell, no lost update (guarded claims + guarded accumulator).
  {
    const raceProduct = await db.product.create({ data: {
      code: `PRD-ADV-RACE-${TS}`, name: "Adversarial race plan", category: "FIXED_DATA", status: "ACTIVE",
      retailPrice: 60000, wholesalePrice: 45000, dataAllowanceMb: 1024, downloadKbps: 10240, uploadKbps: 5120,
      validityDays: 7,
    } });
    const unitPrice = 45000;
    await generateBatch({ productId: raceProduct.id, quantity: 2, actor: ACTOR });
    await creditWallet({ walletId: ag001Wallet.id, amount: 3 * unitPrice, type: "AGENT_FUNDING", reference: `TEST-${TS}-RACE-FUND`, note: "AX-55 race funding", actor: ACTOR });
    agLedgerRefs.push(`TEST-${TS}-RACE-FUND`);
    const walletBeforeRace = (await db.wallet.findUnique({ where: { id: ag001Wallet.id } }))!.balance;
    const spendBefore = (await db.agent.findUnique({ where: { id: agent.id } }))!.monthlySpendKobo;
    const results = await Promise.all([1, 2, 3].map(() =>
      call(SUPER, "POST", "/api/vouchers", { action: "AGENT_PURCHASE", agentId: agent.id, productId: raceProduct.id, quantity: 1 })));
    const wins = results.filter((r) => r.status === 201);
    const losses = results.filter((r) => r.status !== 201);
    const agAfter = (await db.agent.findUnique({ where: { id: agent.id } }))!;
    const walletAfter = (await db.wallet.findUnique({ where: { id: ag001Wallet.id } }))!;
    const invAfter = await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: agent.id, productId: raceProduct.id } } });
    const ownedUnits = await db.voucher.findMany({ where: { ownerAgentId: agent.id, productId: raceProduct.id } });
    const deltaSpend = agAfter.monthlySpendKobo - spendBefore;
    const deltaWallet = walletBeforeRace - walletAfter.balance;
    check("AX-55", "concurrent HTTP purchases cannot oversell stock or corrupt the accumulator",
      wins.length === 2 && losses.length === 1 && String(losses[0]?.json?.error?.code ?? "").includes("INSUFFICIENT_STOCK")
      && ownedUnits.length === 2 && new Set(ownedUnits.map((v) => v.id)).size === 2
      && deltaSpend === 2 * unitPrice && deltaWallet === 2 * unitPrice && (invAfter?.quantity ?? 0) === 2,
      `3 parallel buyers, 2 units -> ${wins.length} x 201 on DISTINCT units, ${losses.length} x ${losses[0]?.status} (${losses[0]?.json?.error?.code}); accumulator +${deltaSpend} == wallet debit ${deltaWallet} kobo, inventory ${invAfter?.quantity} (no oversell, no lost update)`);
    // neutralise: drop the claimed units, the empty race batch, the inventory row
    // and the accumulator; wallet drift compensated at block end (delta pattern).
    for (const v of ownedUnits) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: v.id } });
      await db.voucher.delete({ where: { id: v.id } });
    }
    await db.voucherBatch.deleteMany({ where: { productId: raceProduct.id } });
    await db.agentInventory.deleteMany({ where: { agentId: agent.id, productId: raceProduct.id } });
    await db.agent.update({ where: { id: agent.id }, data: { monthlySpendKobo: spendBefore } });
    await db.product.update({ where: { id: raceProduct.id }, data: { status: "DEACTIVATED" } });
    ag1.monthlySpendKobo = spendBefore;
  }

  // AX-56: concurrent sell race over HTTP — 2 parallel AGENT_SELL for the SAME
  // specific unit (voucherCode mode): the guarded claim hands the code to
  // exactly one receipt; the loser gets NO_STOCK. Two different codes would
  // prove a double-sell; identical single code proves the guard holds.
  {
    const t56 = new Date();
    await generateBatch({ productId: vProduct.id, quantity: 1, actor: ACTOR });
    const bought = await agentPurchase({ agentId: agent.id, productId: vProduct.id, quantity: 1, actor: ACTOR });
    const spendBefore = (await db.agent.findUnique({ where: { id: agent.id } }))!.monthlySpendKobo;
    const results = await Promise.all([1, 2].map(() =>
      call(SUPER, "POST", "/api/vouchers", { action: "AGENT_SELL", agentId: agent.id, voucherCode: bought.codes[0] })));
    const wins = results.filter((r) => r.status === 201);
    const soldCodes = wins.flatMap((r) => r.json?.data?.sold ?? []);
    const unit = await db.voucher.findUnique({ where: { code: bought.codes[0] } });
    check("AX-56", "concurrent sales hand the same code to exactly one buyer (guarded claims)",
      wins.length === 1 && results.filter((r) => r.status !== 201).length === 1 && String(results.find((r) => r.status !== 201)?.json?.error?.code ?? "").includes("NO_STOCK") && soldCodes.length === 1 && soldCodes[0] === bought.codes[0] && unit?.status === "SOLD",
      `2 parallel AGENT_SELL on the same code -> ${wins.length} x 201, ${results.filter((r) => r.status !== 201).length} x ${results.find((r) => r.status !== 201)?.json?.error?.code}; receipt code ${String(soldCodes[0]).slice(0, 9)}… == purchased ${bought.codes[0].slice(0, 9)}…, status SOLD`);
    // neutralise: drop the sold unit, restore accumulator + inventory counters,
    // and remove the fresh-but-unclaimed fixture batch unit.
    if (unit) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: unit.id } });
      await db.voucher.delete({ where: { id: unit.id } });
    }
    const fixtureUnit56 = await db.voucher.findMany({ where: { productId: vProduct.id, status: "AVAILABLE", ownerAgentId: null, createdAt: { gte: t56 } } });
    for (const v of fixtureUnit56) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: v.id, type: "GENERATED" } });
      await db.voucher.delete({ where: { id: v.id } });
    }
    await db.voucherBatch.deleteMany({ where: { createdAt: { gte: t56 }, vouchers: { none: {} } } }).catch(() => { });
    await db.agent.update({ where: { id: agent.id }, data: { monthlySpendKobo: spendBefore } });
    const invRow3 = await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: agent.id, productId: vProduct.id } } });
    if (invRow3) await db.agentInventory.update({ where: { id: invRow3.id }, data: { quantity: Math.max(0, invRow3.quantity - 1), quantitySold: Math.max(0, invRow3.quantitySold - 1) } });
  }

  // AX-58: CSV formula-injection wall over a REAL export — a staff-typed product
  // name of `=HYPERLINK(...)` flows through generateBatch -> agent purchase ->
  // retail sale into the agent report's sales CSV. The export must neutralize
  // the leading formula char (OWASP CSV injection) or Excel executes it.
  {
    const evilProduct = await db.product.create({ data: {
      code: `PRD-ADV-EVL-${TS}`, name: '=HYPERLINK("http://evil.example","pwn")', category: "FIXED_DATA", status: "ACTIVE",
      retailPrice: 50000, wholesalePrice: 40000, dataAllowanceMb: 512, downloadKbps: 10240, uploadKbps: 5120,
      validityDays: 7,
    } });
    const spendBefore = (await db.agent.findUnique({ where: { id: agent.id } }))!.monthlySpendKobo;
    await generateBatch({ productId: evilProduct.id, quantity: 1, actor: ACTOR });
    const bought = await agentPurchase({ agentId: agent.id, productId: evilProduct.id, quantity: 1, actor: ACTOR });
    const sell = await call(SUPER, "POST", "/api/vouchers", { action: "AGENT_SELL", agentId: agent.id, voucherCode: bought.codes[0] });
    const csvRes = await fetch(`${BASE}/api/reports/agent?agentId=${agent.id}&section=sales&format=csv`, { headers: { Cookie: SUPER.cookie } });
    const csvText = await csvRes.text();
    check("AX-58", "report CSV export neutralizes formula-prefixed cells (OWASP CSV injection)",
      sell.status === 201 && csvRes.status === 200 && csvText.includes("\"'=HYPERLINK") && !csvText.includes("\"=HYPERLINK")
        && csvText.split("\n").slice(1).every((l) => !l.startsWith("=")),
      `sold evil-named product ${bought.codes[0].slice(0, 9)}… then exported agent sales CSV (HTTP ${csvRes.status}, ${csvText.split("\n").length - 1} lines): cell opens with "'=HYPERLINK (neutralized apostrophe), no cell starts with an un-neutralized formula`);
    // neutralise: drop the sold unit + txns, the empty batch, inventory + accumulator;
    // the wallet drift from purchase/sell is absorbed by the Stage 3 delta compensation below.
    const unit58 = await db.voucher.findUnique({ where: { code: bought.codes[0] } });
    if (unit58) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: unit58.id } });
      await db.voucher.delete({ where: { id: unit58.id } });
    }
    await db.voucherBatch.deleteMany({ where: { productId: evilProduct.id } });
    await db.agentInventory.deleteMany({ where: { agentId: agent.id, productId: evilProduct.id } });
    await db.agent.update({ where: { id: agent.id }, data: { monthlySpendKobo: spendBefore } });
    await db.product.delete({ where: { id: evilProduct.id } });
    ag1.monthlySpendKobo = spendBefore;
  }

  // Stage 3 wallet neutralisation: delta-compensate AG-001's prepaid wallet to
  // its entry balance (append-only compensations, auditable TEST references).
  {
    const wNow = await db.wallet.findUnique({ where: { id: ag001Wallet.id } });
    const drift = (wNow?.balance ?? 0) - agWalletEntry;
    if (drift !== 0) {
      try {
        if (drift > 0) await debitWallet({ walletId: ag001Wallet.id, amount: drift, type: "ADJUSTMENT", reference: `TEST-${TS}-RECON-AG`, note: "adversarial-suite agent wallet reconciliation", actor: ACTOR });
        else await creditWallet({ walletId: ag001Wallet.id, amount: -drift, type: "ADJUSTMENT", reference: `TEST-${TS}-RECON-AG`, note: "adversarial-suite agent wallet reconciliation", actor: ACTOR });
        console.log(`      AG-001 wallet reconciled: drift ${drift} kobo compensated`);
      } catch (e) { console.log(`      AG-001 wallet reconciliation failed: ${String(e).slice(0, 160)}`); }
    }
    const finalAg = await db.wallet.findUnique({ where: { id: ag001Wallet.id } });
    check("AX-57", "suite leaves AG-001's prepaid wallet at its entry balance (Stage 3 A1 zero drift)",
      (finalAg?.balance ?? -1) === agWalletEntry, `entry ${agWalletEntry}, exit ${finalAg?.balance ?? "?"}, drift ${((finalAg?.balance ?? 0) - agWalletEntry)} kobo`);
  }
}

{
  // AX-59: list pagination abuse — negative pages used to push a negative skip
  // into Prisma (500); `page=999999999` computed an O(offset) scan of ~1e11
  // rows; `pageSize=999999` tried to dump the table. The central listPage guard
  // clamps all three and the response echoes the actually-served window.
  {
    const neg = await call(SUPER, "GET", "/api/customers?page=-3&pageSize=20");
    const deep = await call(SUPER, "GET", "/api/vouchers?page=999999999&pageSize=100");
    const dump = await call(SUPER, "GET", "/api/vouchers?pageSize=999999");
    const dumpRows = (dump.json?.data?.vouchers ?? []).length;
    const deepRows = (deep.json?.data?.vouchers ?? []).length;
    check("AX-59", "pagination abuse clamps: no negative-skip 500, no 1e11 offset scan, no table dump",
      neg.status === 200 && deep.status === 200 && dump.status === 200
        && deepRows <= 100 && dumpRows <= 100 && (deep.json?.data?.page ?? 0) <= 201 && (neg.json?.data?.page ?? -1) === 1,
      `page=-3 -> HTTP ${neg.status} page ${neg.json?.data?.page}; page=999999999 -> HTTP ${deep.status} serving ${deepRows} rows at page ${deep.json?.data?.page} (skip capped at 20000); pageSize=999999 -> ${dumpRows} rows (cap 100)`);
  }

  // AX-60: per-account login brute-force over HTTP — 11 rapid bad passwords on
  // a throwaway account must trip the 429 RATE_LIMITED wall, while a different
  // account logging in at the same instant is untouched (per-account buckets).
  {
    const bfEmail = `adv.bf.${TS}@evil.test`;
    const attempts = await Promise.all(Array.from({ length: 11 }, () =>
      call(null, "POST", "/api/auth/login", { email: bfEmail, password: "totally-wrong" })));
    const limited = attempts.filter((r) => r.status === 429).length;
    // Deterministic wall proof: the burst already pushed count past the limit, so a
    // SEQUENTIAL follow-up inside the same window must 429 (parallel completion
    // order would make indexing a specific attempt racy).
    const postBurst = await call(null, "POST", "/api/auth/login", { email: bfEmail, password: "totally-wrong" });
    const other = await call(null, "POST", "/api/auth/login", { email: "funmi.adeleke@heedfx.ng", password: DEMO_PASSWORD });
    check("AX-60", "11 bad logins trip the per-account 429 wall; concurrent logins for other accounts unaffected",
      limited >= 1 && postBurst.status === 429 && other.status === 200,
      `11 parallel bad logins -> ${limited} x 429 RATE_LIMITED; sequential follow-up in-window -> HTTP ${postBurst.status} (wall holds past the limit); funmi.adeleke@heedfx.ng logged in HTTP ${other.status} in the same window (bucket isolation)`);
  }

  // AX-61: Stage-8 billing/analytics surfaces — permission wall (FR-ADV-005),
  // subscriber-privacy scan over every JSON key (BR-042: the statement/analytics
  // payloads must carry ZERO subscriber-domain keys), CSV export neutralization
  // for an evil-named advertiser, and statement math reconciliation against the
  // raw event trail.
  {
    const evilAdv = await db.advertiser.create({ data: { name: '=HYPERLINK("http://evil.example","pwn")', contactEmail: "billing@evil.example", status: "ACTIVE" } });
    const evilCamp = await db.advertisingCampaign.create({ data: { advertiserId: evilAdv.id, name: `AX61 Billing ${TS}`, status: "LIVE", pricingModel: "CPC", cpcKobo: 250, createdBy: "adv-suite", startsAt: new Date(Date.now() - 60_000) } });
    const evilPlace = await db.advertisementPlacement.create({ data: { campaignId: evilCamp.id, name: "billing probe", surface: "CAPTIVE_PORTAL", status: "ACTIVE", impressions: 1, clicks: 1 } });
    await db.adImpression.create({ data: { placementId: evilPlace.id, campaignId: evilCamp.id, surface: "CAPTIVE_PORTAL", viewerHash: "0123456789abcdef" } });
    await db.adClickEvent.create({ data: { placementId: evilPlace.id, campaignId: evilCamp.id, viewerHash: "0123456789abcdef", revenueKobo: 250 } });

    const denied = await call(AGENT, "GET", "/api/advertising/billing");
    const csvRes = await fetch(`${BASE}/api/advertising/billing?format=csv`, { headers: { Cookie: SUPER.cookie } });
    const csvText = await csvRes.text();
    const bill = await call(SUPER, "GET", "/api/advertising/billing");
    const an = await call(SUPER, "GET", "/api/advertising/analytics?days=30");

    const LEAKY = /(customer|wallet|subscriber|accountId|phone|password|otp)/i; // advertiser contactEmail is advertiser-owned data, deliberately allowed
    const collectKeys = (o: unknown, acc: string[] = []): string[] => {
      if (Array.isArray(o)) { for (const v of o) collectKeys(v, acc); return acc; }
      if (o && typeof o === "object") {
        for (const [k, v] of Object.entries(o as Record<string, unknown>)) { acc.push(k); collectKeys(v, acc); }
      }
      return acc;
    };
    const keys = [...collectKeys(bill.json), ...collectKeys(an.json)];
    const leaked = keys.filter((k) => LEAKY.test(k));
    const stmt = (bill.json?.data?.statements ?? []).find((s: { advertiserId: string }) => s.advertiserId === evilAdv.id);
    const lineStartsOk = csvText.split("\n").slice(1).every((l) => !l.startsWith("="));
    check("AX-61", "Stage-8 billing/analytics: permission wall, zero subscriber keys, neutralized CSV, statement math",
      denied.status === 403 && csvRes.status === 200 && bill.status === 200 && an.status === 200
        && csvText.includes("\"'=HYPERLINK") && !csvText.includes("\"=HYPERLINK") && lineStartsOk
        && leaked.length === 0 && !!stmt && stmt.lifetimeSpendNaira === 2.5 && stmt.windowSpendNaira === 2.5,
      `AGENT billing GET HTTP ${denied.status} (403 wall); CSV HTTP ${csvRes.status} carries "'=HYPERLINK (neutralized apostrophe), no un-neutralized formula cell; ${keys.length} JSON keys scanned across billing+analytics — 0 subscriber-domain keys; evil advertiser statement ₦2.50 lifetime == ₦2.50 window == 1 click x ₦2.50 CPC`);

    // neutralise: events -> placement -> campaign -> advertiser (no wallet rails)
    await db.adClickEvent.deleteMany({ where: { campaignId: evilCamp.id } });
    await db.adImpression.deleteMany({ where: { campaignId: evilCamp.id } });
    await db.advertisementPlacement.delete({ where: { id: evilPlace.id } });
    await db.advertisingCampaign.delete({ where: { id: evilCamp.id } });
    await db.advertiser.delete({ where: { id: evilAdv.id } });
  }

  // AX-62: cross-process reference generator collision — the HFX-SUB- sequence
  // is cached per process, so a verification suite, seed run or a second server
  // instance can advance the shared sequence past this process's counter; the
  // next purchase used to die on the unique constraint with a raw 500 (P2002).
  // Poison the EXACT reference the library is about to mint, then buy through
  // purchaseSubscription: the create must retry through P2002, re-sync the
  // sequence from the DB max and complete — the customer never sees a 500.
  {
    const { purchaseSubscription, newSubRef } = await import("../../src/lib/subscription");
    const probeAcct = await db.customerAccount.findFirst({ include: { services: true } });
    const svc62 = probeAcct?.services?.[0];
    const freeProduct = await db.product.create({ data: {
      code: `PRD-COL-${TS}`, name: `Collision Probe ${TS}`, category: "FIXED_DATA", status: "ACTIVE",
      retailPrice: 0, dataAllowanceMb: 128, downloadKbps: 10240, uploadKbps: 5120,
      validityDays: 1, effectiveFrom: new Date(Date.now() - 60_000),
    } });
    const warm = await newSubRef(); // populate this process's cached counter
    const nextNum = parseInt(warm.replace("HFX-SUB-", ""), 10) + 1;
    const poisoned = `HFX-SUB-${String(nextNum).padStart(6, "0")}`;
    const poisonRow = await db.subscription.create({ data: {
      reference: poisoned, customerAccountId: probeAcct!.id, serviceId: svc62!.id, productId: freeProduct.id,
      status: "DRAFT", source: "ADMIN_GRANT", priceAtPurchase: 0,
    } });
    const out = await purchaseSubscription({ serviceId: svc62!.id, productId: freeProduct.id, activationMode: "SCHEDULED", scheduledActivationTime: new Date(Date.now() + 36e5), source: "ADMIN_GRANT" });
    const expected = `HFX-SUB-${String(nextNum + 1).padStart(6, "0")}`;
    check("AX-62", "purchase survives a cross-process sequence collision (P2002 retry + re-sync)",
      out.reference === expected && out.status === "SCHEDULED",
      `HFX-SUB-${nextNum} poisoned (held by another process) -> create retried through P2002, completed at ${expected} SCHEDULED — no 500, no lost purchase`);
    // neutralise: events -> both subscriptions -> probe product (no wallet rails touched)
    await db.subscriptionEvent.deleteMany({ where: { subscriptionId: { in: [out.subscriptionId, poisonRow.id] } } });
    await db.subscription.delete({ where: { id: out.subscriptionId } });
    await db.subscription.delete({ where: { id: poisonRow.id } });
    await db.product.delete({ where: { id: freeProduct.id } });
  }

  // AX-47: zero-drift tripwire — every wallet probe must neutralise to its exact pre-probe
  // balance; the suite exits with the shared fixture wallet at its entry balance.
  const w = entryWalletId ? await db.wallet.findUnique({ where: { id: entryWalletId } }) : null;
  const drift = (w?.balance ?? 0) - entryWalletBalance;
  check("AX-47", "suite leaves the shared fixture wallet at its entry balance (zero ledger-less drift)",
    !!w && drift === 0, `entry ${entryWalletBalance} kobo, exit ${w?.balance ?? "?"}, drift ${drift} kobo`);
}

console.log(`\nADVERSARIAL SUITE COMPLETE: ${pass} PASS / ${fail} FAIL`);
await db.$disconnect();
process.exit(fail === 0 ? 0 : 1);
