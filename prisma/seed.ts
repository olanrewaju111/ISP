/**
 * Heedfx ISP Platform — demo seed
 * Creates a coherent dataset for the Core ISP Management Platform demo:
 * staff RBAC, agents, products, FUP policies, NAS devices, customers with
 * services & subscriptions in every SRS 6.1 lifecycle state, wallets/ledger,
 * payments, voucher batches & agent inventory, promotions, RADIUS sessions,
 * support tickets, notifications, audit trail, advertising entities.
 */
import { PrismaClient } from "../src/lib/prisma-client";
import { createHash, randomBytes } from "node:crypto";
// §38: single source of truth for the funding-instruction keys/labels/defaults
// (pure module — safe to import from the seed).
import { FUNDING_CATEGORY, FUNDING_DEMO, FUNDING_SETTING_SPECS } from "../src/lib/funding";

const db = new PrismaClient();

const K = (naira: number) => Math.round(naira * 100); // naira -> kobo
const now = new Date();
const daysAgo = (d: number) => new Date(now.getTime() - d * 864e5);
const daysAhead = (d: number) => new Date(now.getTime() + d * 864e5);
const hoursAhead = (h: number) => new Date(now.getTime() + h * 36e5);
const hoursAgo = (h: number) => new Date(now.getTime() - h * 36e5);
const minsAgo = (m: number) => new Date(now.getTime() - m * 6e4);

const hash = (pw: string) => createHash("sha256").update(`hfx-demo:${pw}`).digest("hex");
const vcode = () => {
  const seg = () => randomBytes(3).toString("hex").toUpperCase().slice(0, 4);
  return `HFXV-${seg()}-${seg()}-${seg()}`;
};
const pick = <T,>(arr: T[]) => arr[Math.floor(Math.random() * arr.length)];
const ri = (min: number, max: number) => Math.floor(min + Math.random() * (max - min + 1));
const periodKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

let cSeq = 0, aSeq = 0, sSeq = 0, subSeq = 0, paySeq = 0, tktSeq = 0, ledSeq = 0;
const custCode = () => `HFX-C-${String(++cSeq).padStart(4, "0")}`;
const acctCode = () => `HFX-A-${String(++aSeq).padStart(4, "0")}`;
const svcCode = () => `HFX-S-${String(++sSeq).padStart(4, "0")}`;
const subRef = () => `HFX-SUB-${String(++subSeq).padStart(6, "0")}`;
const payRef = () => `PAY-${String(++paySeq).padStart(6, "0")}`;
const tktRef = () => `TKT-${String(++tktSeq).padStart(4, "0")}`;
const ledRef = () => `WLT-${String(++ledSeq).padStart(6, "0")}`;

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Demo seed is disabled in production. Use the dedicated production admin bootstrap.");
  }
  if (process.env.ALLOW_DEMO_SEED !== "true") {
    throw new Error("Demo seed is disabled by default. Set ALLOW_DEMO_SEED=true only for an isolated demo/test database.");
  }
  console.log("Seeding Heedfx ISP platform...");

  // ---------- System settings ----------
  const settings: [string, string, string, string][] = [
    ["interim_interval_sec", "300", "NETWORK", "RADIUS Interim-Update interval (BR-021)"],
    ["session_timeout_min", "30", "SECURITY", "Administrative session expiry (FR-IAM-008)"],
    ["renewal_retry_minutes", "120", "BILLING", "Auto-renewal retry interval (FR-REN-010)"],
    ["renewal_max_attempts", "3", "BILLING", "Max renewal attempts per cycle"],
    ["grace_period_hours", "24", "BILLING", "Post-failure grace period (FR-REN-011)"],
    ["rollover_grace_daily_hours", "24", "BILLING", "Rollover grace for daily plans (hours)"],
    ["rollover_grace_weekly_days", "7", "BILLING", "Rollover grace for weekly plans (days)"],
    ["rollover_grace_monthly_days", "7", "BILLING", "Rollover grace for monthly plans (days)"],
    ["fup_throttle_default_kbps", "5120", "NETWORK", "Default post-FUP throttle speed"],
    ["duplicate_match_rule", "PHONE_EXACT,EMAIL_EXACT", "CUSTOMERS", "Duplicate detection rules (FR-CUS-008)"],
    ["agent_purchase_limit_naira", "5000000", "AGENTS", "Monthly agent purchase limit (FR-AGT-007)"],
    ["payment_expiry_minutes", "30", "FINANCE", "Pending payment expiry window"],
    ["platform_currency", "NGN", "GENERAL", "Operating currency"],
  ];
  for (const [key, value, category, label] of settings) {
    await db.systemSetting.create({ data: { key, value, category, label, updatedBy: "system" } });
  }
  // §38: agent wallet funding instructions (FICTIONAL demo details — the same
  // values are the endpoint's lazy defaults; finance replaces them in
  // Settings → FUNDING before real money moves).
  for (const spec of FUNDING_SETTING_SPECS) {
    await db.systemSetting.create({ data: { key: spec.key, value: FUNDING_DEMO[spec.key], category: FUNDING_CATEGORY, label: spec.label, updatedBy: "system" } });
  }

  // ---------- Roles & permissions ----------
  const roles = [
    ["SUPER_ADMIN", "Super Administrator", "Full platform access"],
    ["ISP_ADMIN", "ISP Administrator", "Operational administration"],
    ["FINANCE_MANAGER", "Finance Manager", "Wallets, payments, reconciliation"],
    ["NETWORK_ADMIN", "Network Administrator", "NAS, RADIUS, gateway enforcement"],
    ["MARKETING_MANAGER", "Marketing Manager", "Products, promotions"],
    ["SUPPORT_MANAGER", "Customer Support Manager", "Tickets, assignment, escalation"],
    ["SUPPORT_AGENT", "Customer Support Agent", "Ticket handling"],
    ["AGENT_MANAGER", "Agent Manager", "Agent oversight and inventory"],
    ["AGENT", "Channel Agent", "Agent portal: inventory and sales"],
    ["AUDITOR", "Auditor", "Read-only audit access"],
  ] as const;
  for (const [code, name, description] of roles) {
    await db.role.create({ data: { code, name, description } });
  }
  const perms: [string, string, string, string][] = [
    ["dashboard.view", "REPORTS", "read", "View dashboards"],
    ["customers.read", "CUSTOMERS", "read", "View customers"],
    ["customers.write", "CUSTOMERS", "write", "Create/edit customers"],
    ["services.write", "CUSTOMERS", "write", "Manage services"],
    ["subscriptions.read", "SUBSCRIPTIONS", "read", "View subscriptions"],
    ["subscriptions.write", "SUBSCRIPTIONS", "write", "Manage subscriptions & lifecycle"],
    ["products.read", "MARKETING", "read", "View product catalogue"],
    ["products.write", "MARKETING", "write", "Manage products"],
    ["promotions.read", "MARKETING", "read", "View promotions"],
    ["promotions.write", "MARKETING", "write", "Manage promotions"],
    ["advertising.read", "ADVERTISING", "read", "View advertisers, campaigns & creatives"],
    ["advertising.write", "ADVERTISING", "write", "Manage advertising & approve creatives"],
    ["finance.read", "FINANCE", "read", "View wallets & payments"],
    ["finance.fund", "FINANCE", "write", "Fund/adjust wallets"],
    ["finance.confirm", "FINANCE", "write", "Confirm provider payments"],
    ["agents.read", "AGENTS", "read", "View agents"],
    ["agents.write", "AGENTS", "write", "Onboard/manage agents"],
    ["vouchers.read", "VOUCHERS", "read", "View voucher inventory"],
    ["vouchers.generate", "VOUCHERS", "write", "Generate voucher batches"],
    ["vouchers.redeem", "VOUCHERS", "write", "Redeem voucher codes"],
    ["network.read", "NETWORK", "read", "View NAS & sessions"],
    ["network.write", "NETWORK", "write", "Manage NAS & enforcement"],
    ["support.read", "SUPPORT", "read", "View tickets"],
    ["support.write", "SUPPORT", "write", "Handle tickets"],
    ["support.assign", "SUPPORT", "approve", "Assign/escalate tickets"],
    ["hotspot.device_rebind", "SUPPORT", "approve", "Issue audited hotspot device-rebind claims"],
    ["reports.view", "REPORTS", "read", "Run reports"],
    ["audit.view", "SYSTEM", "read", "View audit trail"],
    ["settings.write", "SYSTEM", "admin", "Platform settings"],
    ["agent.portal", "AGENTS", "read", "Agent portal access"],
  ];
  const permIds: Record<string, string> = {};
  for (const [code, module, action, description] of perms) {
    const p = await db.permission.create({ data: { code, module, action, description } });
    permIds[code] = p.id;
  }
  const rolePerms: Record<string, string[]> = {
    SUPER_ADMIN: perms.map((p) => p[0]),
    ISP_ADMIN: ["dashboard.view", "customers.read", "customers.write", "services.write", "subscriptions.read", "subscriptions.write", "products.read", "agents.read", "vouchers.read", "vouchers.generate", "vouchers.redeem", "network.read", "support.read", "reports.view", "audit.view", "finance.read", "hotspot.device_rebind"],
    FINANCE_MANAGER: ["dashboard.view", "customers.read", "subscriptions.read", "finance.read", "finance.fund", "finance.confirm", "reports.view", "audit.view"],
    NETWORK_ADMIN: ["dashboard.view", "customers.read", "subscriptions.read", "network.read", "network.write", "reports.view"],
    MARKETING_MANAGER: ["dashboard.view", "customers.read", "products.read", "products.write", "promotions.read", "promotions.write", "advertising.read", "advertising.write", "reports.view"],
    SUPPORT_MANAGER: ["dashboard.view", "customers.read", "subscriptions.read", "support.read", "support.write", "support.assign", "reports.view", "hotspot.device_rebind"],
    SUPPORT_AGENT: ["customers.read", "subscriptions.read", "support.read", "support.write"],
    AGENT_MANAGER: ["dashboard.view", "agents.read", "agents.write", "vouchers.read", "reports.view"],
    AGENT: ["agent.portal"],
    AUDITOR: ["audit.view", "reports.view"],
  };
  for (const [roleCode, codes] of Object.entries(rolePerms)) {
    for (const code of codes) {
      await db.rolePermission.create({ data: { roleCode, permissionId: permIds[code] } });
    }
  }

  // ---------- Staff users ----------
  const staff = [
    ["adebayo.ogundimu@heedfx.ng", "Adebayo Ogundimu", "SUPER_ADMIN"],
    ["funmi.adeleke@heedfx.ng", "Funmi Adeleke", "ISP_ADMIN"],
    ["chinedu.okafor@heedfx.ng", "Chinedu Okafor", "FINANCE_MANAGER"],
    ["tunde.bakare@heedfx.ng", "Tunde Bakare", "NETWORK_ADMIN"],
    ["amaka.eze@heedfx.ng", "Amaka Eze", "MARKETING_MANAGER"],
    ["ibrahim.musa@heedfx.ng", "Ibrahim Musa", "SUPPORT_MANAGER"],
    ["ngozi.balogun@heedfx.ng", "Ngozi Balogun", "SUPPORT_AGENT"],
    ["yusuf.abdulkarim@heedfx.ng", "Yusuf Abdulkarim", "AGENT_MANAGER"],
    ["ifeoma.nwachukwu@heedfx.ng", "Ifeoma Nwachukwu", "AUDITOR"],
  ] as const;
  const staffIds: Record<string, string> = {};
  for (const [email, name, roleCode] of staff) {
    const u = await db.user.create({
      data: { email, name, passwordHash: hash("demo123"), roleCode, status: "ACTIVE", phone: `+23480${ri(10000000, 99999999)}`, lastLoginAt: daysAgo(ri(0, 2)) },
    });
    staffIds[name] = u.id;
  }
  const ADMIN = "Adebayo Ogundimu";

  // ---------- FUP policies ----------
  const fupHome = await db.fUPPolicy.create({
    data: { code: "FUP-HOME-FAIR", name: "Home Fair Usage", measure: "COMBINED", period: "MONTHLY", thresholdMb: 1048576, postSpeedKbps: 5120, postAction: "THROTTLE", notifyThresholds: "[50,75,90,100]", version: 1, effectiveFrom: daysAgo(90) },
  });
  const fupSme = await db.fUPPolicy.create({
    data: { code: "FUP-SME-FAIR", name: "SME Fair Usage", measure: "COMBINED", period: "MONTHLY", thresholdMb: 3145728, postSpeedKbps: 20480, postAction: "THROTTLE", notifyThresholds: "[50,75,90,100]", version: 1, effectiveFrom: daysAgo(90) },
  });
  const fupNight = await db.fUPPolicy.create({
    data: { code: "FUP-NIGHT-CAP", name: "Night Owl Cap", measure: "COMBINED", period: "CYCLE", thresholdMb: 102400, postSpeedKbps: 1024, postAction: "THROTTLE", notifyThresholds: "[80,100]", version: 1, effectiveFrom: daysAgo(60) },
  });

  // ---------- Products ----------
  const mkProduct = async (data: any) => {
    const p = await db.product.create({ data });
    await db.productVersion.create({
      data: { productId: p.id, version: 1, snapshot: JSON.stringify({ price: p.retailPrice, wholesale: p.wholesalePrice, dl: p.downloadKbps, ul: p.uploadKbps, allowance: p.dataAllowanceMb, validityDays: p.validityDays }) },
    });
    return p;
  };
  const pHomeLite = await mkProduct({ code: "PRD-HOME-LITE", name: "Home Lite 10Mbps", category: "UNLIMITED", retailPrice: K(8500), wholesalePrice: K(7000), validityDays: 30, downloadKbps: 10240, uploadKbps: 4096, dataAllowanceMb: null, fupPolicyId: fupHome.id, terms: "Unlimited subject to Fair Usage Policy. After 1TB combined monthly usage, speed reduces to 5Mbps until cycle reset." });
  const pHomePlus = await mkProduct({ code: "PRD-HOME-PLUS", name: "Home Plus 20Mbps", category: "UNLIMITED", retailPrice: K(15000), wholesalePrice: K(12500), validityDays: 30, downloadKbps: 20480, uploadKbps: 8192, dataAllowanceMb: null, fupPolicyId: fupHome.id, terms: "Unlimited subject to Fair Usage Policy. After 1TB combined monthly usage, speed reduces to 5Mbps until cycle reset." });
  const pHomePro = await mkProduct({ code: "PRD-HOME-PRO", name: "Home Pro 40Mbps", category: "UNLIMITED", retailPrice: K(25000), wholesalePrice: K(20500), validityDays: 30, downloadKbps: 40960, uploadKbps: 15360, dataAllowanceMb: null, fupPolicyId: fupHome.id, terms: "Unlimited subject to Fair Usage Policy. After 1TB combined monthly usage, speed reduces to 5Mbps until cycle reset." });
  const pSme50 = await mkProduct({ code: "PRD-SME-50", name: "SME Business 50Mbps", category: "SPEED_RATED", retailPrice: K(45000), wholesalePrice: K(38000), validityDays: 30, downloadKbps: 51200, uploadKbps: 25600, dataAllowanceMb: null, fupPolicyId: fupSme.id, serviceCategories: JSON.stringify(["SME", "ENTERPRISE"]), terms: "Business-grade bandwidth with 3TB fair usage, then 20Mbps." });
  const pEnt100 = await mkProduct({ code: "PRD-ENT-100", name: "Enterprise Dedicated 100Mbps", category: "SPEED_RATED", retailPrice: K(250000), validityDays: 30, downloadKbps: 102400, uploadKbps: 102400, dataAllowanceMb: null, serviceCategories: JSON.stringify(["ENTERPRISE"]), terms: "1:1 dedicated bandwidth. No fair usage cap. SLA-backed." });
  const pDayPass = await mkProduct({ code: "PRD-DAY-PASS", name: "Day Pass 24h", category: "TIME_BASED", retailPrice: K(500), wholesalePrice: K(350), validityHours: 24, downloadKbps: 10240, uploadKbps: 4096, terms: "24-hour access from activation. Ideal for visitors and short stays." });
  const pWeekSurf = await mkProduct({ code: "PRD-WEEK-SURF", name: "Weekly Surf 15GB", category: "FIXED_DATA", retailPrice: K(2000), wholesalePrice: K(1500), validityDays: 7, downloadKbps: 15360, uploadKbps: 8192, dataAllowanceMb: 15360, rolloverEnabled: true, rolloverMaxMb: 5 * 1024, terms: "15GB fixed allowance valid 7 days. No fair usage throttling. Up to 5GB of unused data rolls over for 7 days." });
  const pFlex30 = await mkProduct({ code: "PRD-FLEX-30", name: "Flex Fiber 30GB Monthly", category: "FIXED_DATA", retailPrice: K(5500), wholesalePrice: K(4200), validityDays: 30, downloadKbps: 20480, uploadKbps: 10240, dataAllowanceMb: 30 * 1024, rolloverEnabled: true, rolloverMaxMb: 10 * 1024, terms: "30GB fixed allowance valid 30 days. Up to 10GB unused data rolls into the next cycle and stays usable for the monthly rollover grace period (Settings → BILLING)." });
  const pNightOwl = await mkProduct({ code: "PRD-NIGHT-OWL", name: "Night Owl Promo 10Mbps", category: "PROMOTIONAL", retailPrice: K(3500), validityDays: 30, downloadKbps: 10240, uploadKbps: 3072, dataAllowanceMb: null, fupPolicyId: fupNight.id, terms: "Promotional night plan. 100GB cycle cap then 1Mbps." });
  const pStaffComp = await mkProduct({ code: "PRD-STAFF-COMP", name: "Complimentary Staff Access", category: "COMPLIMENTARY", retailPrice: 0, validityDays: 30, downloadKbps: 20480, uploadKbps: 10240, terms: "Internal complimentary access. Non-transferable (BR-019)." });

  // ---------- NAS devices & gateway policies ----------
  const nasLkk = await db.nASDevice.create({
    data: { code: "NAS-LKK-01", name: "Lekki Core Router", vendor: "MIKROTIK", model: "CCR2004-1G-2XS", softwareVersion: "RouterOS 7.14", ipAddress: "10.10.4.1", hotspotAddress: "10.32.0.1", site: "Lekki POP", status: "ONLINE", capabilitiesJson: JSON.stringify({ coa: true, disconnect: true, api: true, strictQuota: true }), interimIntervalSec: 300, lastSeenAt: minsAgo(1) },
  });
  const nasIke = await db.nASDevice.create({
    data: { code: "NAS-IKE-01", name: "Ikeja BNG", vendor: "OPNSENSE", model: "VM-Build", softwareVersion: "24.7", ipAddress: "10.10.8.1", site: "Ikeja POP", status: "ONLINE", capabilitiesJson: JSON.stringify({ coa: true, disconnect: true, api: true, strictQuota: false }), interimIntervalSec: 300, lastSeenAt: minsAgo(2) },
  });
  const nasAja = await db.nASDevice.create({
    data: { code: "NAS-AJA-01", name: "Ajah Edge", vendor: "MIKROTIK", model: "hEX S", softwareVersion: "RouterOS 7.13", ipAddress: "10.10.12.1", site: "Ajah POP", status: "MAINTENANCE", capabilitiesJson: JSON.stringify({ coa: false, disconnect: true, api: true, strictQuota: false }), interimIntervalSec: 300, lastSeenAt: hoursAgo(3) },
  });
  await db.gatewayPolicy.create({ data: { name: "Home 10M Profile", nasDeviceId: nasLkk.id, productCode: pHomeLite.code, downloadKbps: 10240, uploadKbps: 4096, priority: 10 } });
  await db.gatewayPolicy.create({ data: { name: "Home 20M Profile", nasDeviceId: nasLkk.id, productCode: pHomePlus.code, downloadKbps: 20480, uploadKbps: 8192, priority: 10 } });
  await db.gatewayPolicy.create({ data: { name: "SME 50M Profile", nasDeviceId: nasIke.id, productCode: pSme50.code, downloadKbps: 51200, uploadKbps: 25600, priority: 20 } });
  await db.gatewayPolicy.create({ data: { name: "Day Pass 10M Profile", nasDeviceId: nasAja.id, productCode: pDayPass.code, downloadKbps: 10240, uploadKbps: 4096, priority: 5 } });

  // ---------- Agents ----------
  const mkAgent = (data: any) => db.agent.create({ data });
  const ag1 = await mkAgent({ code: "AG-001", businessName: "FreedomNet Hub", contactName: "Emeka Duru", phone: "+2348033445566", email: "emeka@freedomnet.ng", region: "Ikorodu", status: "ACTIVE", commissionRate: 0.12, monthlySpendKobo: K(42000) });
  const ag2 = await mkAgent({ code: "AG-002", businessName: "SwiftLink Digital", contactName: "Zainab Adeleke", phone: "+2348052233445", email: "zainab@swiftlink.ng", region: "Surulere", status: "ACTIVE", commissionRate: 0.1, monthlySpendKobo: K(33000) });
  const ag3 = await mkAgent({ code: "AG-003", businessName: "Coastal Connect", contactName: "Wale Adeoye", phone: "+2348077654321", email: "wale@coastalconnect.ng", region: "Ajah", status: "PENDING", commissionRate: 0.1 });
  await db.user.create({ data: { email: "agent.freedomnet@heedfx.ng", name: "Emeka Duru (FreedomNet)", passwordHash: hash("demo123"), roleCode: "AGENT", agentId: ag1.id, status: "ACTIVE" } });

  // ---------- Voucher batches ----------
  const batchDay = await db.voucherBatch.create({ data: { batchCode: "VB-2026-001", productId: pDayPass.id, quantity: 500, note: "Day Pass launch batch for agent channel", createdBy: ADMIN } });
  const batchWeek = await db.voucherBatch.create({ data: { batchCode: "VB-2026-002", productId: pWeekSurf.id, quantity: 200, note: "Weekly Surf retail batch", createdBy: ADMIN } });

  const dayCodes: string[] = [];
  const weekCodes: string[] = [];
  const mkVoucher = (batchId: string, productId: string, status: string, wholesaleCost: number, retailPrice: number, ownerAgentId?: string, extra?: any) =>
    db.voucher.create({ data: { code: vcode(), batchId, productId, status, wholesaleCost, retailPrice, ownerAgentId: ownerAgentId ?? null, ...extra } });

  // Day pass batch: 406 available central, 120 purchased by AG-001, 2 sold by agent, 4 redeemed, 8 reserved... (sums to 500 below)
  for (let i = 0; i < 406; i++) dayCodes.push((await mkVoucher(batchDay.id, pDayPass.id, "AVAILABLE", K(350), K(500))).code);
  for (let i = 0; i < 120; i++) dayCodes.push((await mkVoucher(batchDay.id, pDayPass.id, "PURCHASED", K(350), K(500), ag1.id)).code);
  for (let i = 0; i < 2; i++) dayCodes.push((await mkVoucher(batchDay.id, pDayPass.id, "SOLD", K(350), K(500), ag1.id, { soldAt: daysAgo(ri(1, 5)), soldToAccount: null })).code);
  // 4 redeemed day passes: linked later to subscriptions
  const dayRedeemedCodes: string[] = [];
  for (let i = 0; i < 4; i++) {
    const v = await mkVoucher(batchDay.id, pDayPass.id, "REDEEMED", K(350), K(500), ag1.id, { soldAt: daysAgo(ri(2, 8)), redeemedAt: daysAgo(ri(0, 1)) });
    dayRedeemedCodes.push(v.code);
    dayCodes.push(v.code);
  }
  for (let i = 0; i < 8; i++) dayCodes.push((await mkVoucher(batchDay.id, pDayPass.id, "RESERVED", K(350), K(500))).code);
  // Weekly surf: 138 available, 60 purchased by AG-002, 1 redeemed by customer, 1 revoked
  for (let i = 0; i < 138; i++) weekCodes.push((await mkVoucher(batchWeek.id, pWeekSurf.id, "AVAILABLE", K(1500), K(2000))).code);
  for (let i = 0; i < 60; i++) weekCodes.push((await mkVoucher(batchWeek.id, pWeekSurf.id, "PURCHASED", K(1500), K(2000), ag2.id)).code);
  const weekRedeemed = await mkVoucher(batchWeek.id, pWeekSurf.id, "REDEEMED", K(1500), K(2000), ag2.id, { soldAt: daysAgo(6), redeemedAt: daysAgo(6) });
  await mkVoucher(batchWeek.id, pWeekSurf.id, "REVOKED", K(1500), K(2000), undefined, { expiresAt: daysAgo(1) });
  weekCodes.push(weekRedeemed.code);

  // Agent inventory aggregates (FR-VCH-008 cost snapshot)
  await db.agentInventory.create({ data: { agentId: ag1.id, productId: pDayPass.id, quantity: 122, quantitySold: 6, wholesaleCostSnapshot: K(350) } });
  await db.agentInventory.create({ data: { agentId: ag2.id, productId: pWeekSurf.id, quantity: 59, quantitySold: 1, wholesaleCostSnapshot: K(1500) } });

  // Voucher transactions sample
  const ag1Vouchers = await db.voucher.findMany({ where: { ownerAgentId: ag1.id }, take: 5 });
  for (const v of ag1Vouchers) {
    await db.voucherTransaction.create({ data: { voucherId: v.id, type: "PURCHASED_BY_AGENT", actor: "Emeka Duru", agentId: ag1.id, note: "Wholesale purchase", createdAt: daysAgo(9) } });
  }
  const ag2Vouchers = await db.voucher.findMany({ where: { ownerAgentId: ag2.id }, take: 5 });
  for (const v of ag2Vouchers) {
    await db.voucherTransaction.create({ data: { voucherId: v.id, type: "PURCHASED_BY_AGENT", actor: "Zainab Adeleke", agentId: ag2.id, note: "Wholesale purchase", createdAt: daysAgo(8) } });
  }

  // ---------- Customers, accounts, wallets, services, subscriptions ----------
  type CustSpec = {
    name: string; type: string; email: string; phone: string; area: string; address: string;
    balance: number; verified?: boolean; status?: string;
    services: { name: string; type: string; nas: string; status: string; identity: string; subs: any[] }[];
  };
  const GB = 1024;
  const customers: CustSpec[] = [
    {
      name: "Adebayo Johnson", type: "RESIDENTIAL", email: "abayoj@gmail.com", phone: "+2348031110001", area: "Lekki Phase 1", address: "4B Admiralty Way, Lekki", balance: K(5200), verified: true,
      services: [
        { name: "Home Fibre — Admiralty", type: "PPPOE", nas: "NAS-LKK-01", status: "ACTIVE", identity: "abayoj.lek1", subs: [
          { product: pHomePro, status: "ACTIVE", started: 22, expiresIn: 8, usedGb: 612, autoRenew: true, source: "WALLET" },
        ] },
        { name: "Guest Unit — Day Access", type: "HOTSPOT", nas: "NAS-LKK-01", status: "ACTIVE", identity: "abayoj.guest", subs: [
          { product: pDayPass, status: "EXPIRED", started: 12, expiresIn: -9, usedGb: 3.2, source: "VOUCHER", voucherCode: dayRedeemedCodes[0] },
        ] },
      ],
    },
    {
      name: "Chiamaka Nwosu", type: "RESIDENTIAL", email: "chiamaka.n@outlook.com", phone: "+2348031110002", area: "Ikoyi", address: "18B Bourdillon Road, Ikoyi", balance: K(15800), verified: true,
      services: [
        { name: "Home Fibre — Bourdillon", type: "PPPOE", nas: "NAS-LKK-01", status: "ACTIVE", identity: "chiamaka.iky1", subs: [
          { product: pHomePlus, status: "ACTIVE", started: 27, expiresIn: 3, usedGb: 780, autoRenew: true, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Eko Digital Hub", type: "SME", email: "ops@ekodigital.ng", phone: "+2348031110003", area: "Yaba", address: "Plot 7 Herbert Macaulay Way, Yaba", balance: K(84200), verified: true,
      services: [
        { name: "Office Link — Main Hall", type: "PPPOE", nas: "NAS-IKE-01", status: "ACTIVE", identity: "ekodigital.yab1", subs: [
          { product: pSme50, status: "ACTIVE", started: 19, expiresIn: 11, usedGb: 1580, autoRenew: true, source: "WALLET" },
        ] },
        { name: "Backup Link — Studio", type: "PPPOE", nas: "NAS-IKE-01", status: "SUSPENDED", identity: "ekodigital.yab2", subs: [
          { product: pWeekSurf, status: "EXPIRED", started: 20, expiresIn: -13, usedGb: 15.0, source: "VOUCHER", voucherCode: "HFXV-CENTRAL-REDEEM-1" },
        ] },
      ],
    },
    {
      name: "Zenith Freight Ltd", type: "ENTERPRISE", email: "it@zenithfreight.com", phone: "+2348031110004", area: "Apapa", address: "22 Wharf Road, Apapa", balance: K(410000), verified: true,
      services: [
        { name: "Dedicated Link — HQ", type: "DEDICATED", nas: "NAS-IKE-01", status: "ACTIVE", identity: "zenith.apa1", subs: [
          { product: pEnt100, status: "ACTIVE", started: 45, expiresIn: 15, usedGb: 5120, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Tunde Salami", type: "RESIDENTIAL", email: "tsalami@yahoo.com", phone: "+2348031110005", area: "Surulere", address: "9 Adeniran Ogunsanya, Surulere", balance: K(900), verified: true,
      services: [
        { name: "Home Fibre — Adeniran", type: "PPPOE", nas: "NAS-IKE-01", status: "ACTIVE", identity: "tsalami.srl1", subs: [
          { product: pHomeLite, status: "ACTIVE", started: 6, expiresIn: 24, usedGb: 190, source: "VOUCHER", voucherCode: weekRedeemed.code },
        ] },
      ],
    },
    {
      name: "Folake Adeyemi", type: "RESIDENTIAL", email: "folake.a@gmail.com", phone: "+2348031110006", area: "Magodo", address: "CMD Road, Magodo GRA", balance: K(16500), verified: true,
      services: [
        { name: "Home Fibre — Magodo", type: "PPPOE", nas: "NAS-IKE-01", status: "PENDING_INSTALL", identity: "folake.mgd1", subs: [
          { product: pHomePlus, status: "SCHEDULED", started: 0, activateIn: 1, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Gbenga Ogunleye", type: "RESIDENTIAL", email: "gbenga.og@gmail.com", phone: "+2348031110007", area: "Ikorodu", address: "Odogunyan, Ikorodu", balance: K(400), verified: false,
      services: [
        { name: "Home Fibre — Odogunyan", type: "PPPOE", nas: "NAS-LKK-01", status: "ACTIVE", identity: "gbenga.ikd1", subs: [
          { product: pHomeLite, status: "ACTIVE", started: 25, expiresIn: 5, usedGb: 430, source: "VOUCHER", voucherCode: dayRedeemedCodes[1] },
        ] },
      ],
    },
    {
      name: "Mama T Catering", type: "SME", email: "hello@mamat.ng", phone: "+2348031110008", area: "Ikeja", address: "Allen Avenue, Ikeja", balance: 0, verified: false,
      services: [
        { name: "Shop Link — Allen", type: "PPPOE", nas: "NAS-IKE-01", status: "PENDING_INSTALL", identity: "mamat.ike1", subs: [
          { product: pHomePlus, status: "PENDING_PAYMENT", started: 0, source: "PAYMENT" },
        ] },
      ],
    },
    {
      name: "Kelechi Obi", type: "RESIDENTIAL", email: "kelechi.obi@gmail.com", phone: "+2348031110009", area: "Ajah", address: "Abraham Adesanya Estate, Ajah", balance: K(27400), verified: true,
      services: [
        { name: "Home Fibre — Abraham Adesanya", type: "PPPOE", nas: "NAS-AJA-01", status: "ACTIVE", identity: "kelechi.aja1", subs: [
          { product: pHomePro, status: "ACTIVE", started: 28, expiresIn: 2, usedGb: 1050, autoRenew: true, fupRestricted: true, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Halima Bello", type: "RESIDENTIAL", email: "halima.b@gmail.com", phone: "+2348031110010", area: "Ikeja", address: "Obafemi Awolowo Way, Ikeja", balance: 0, verified: true,
      services: [
        { name: "Home Fibre — OAW", type: "PPPOE", nas: "NAS-IKE-01", status: "SUSPENDED", identity: "halima.ike1", subs: [
          { product: pHomeLite, status: "EXPIRED", started: 35, expiresIn: -5, usedGb: 640, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Seun Adesanya", type: "RESIDENTIAL", email: "seun.ades@gmail.com", phone: "+2348031110011", area: "Yaba", address: "Alagomeji, Yaba", balance: K(300), verified: true,
      services: [
        { name: "Home Fibre — Alagomeji", type: "PPPOE", nas: "NAS-IKE-01", status: "ACTIVE", identity: "seun.yab1", subs: [
          { product: pHomePlus, status: "ACTIVE", started: 28, expiresIn: 2, usedGb: 690, autoRenew: true, renewalRisk: true, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Ravi Logistics Ltd", type: "SME", email: "noc@ravilog.com", phone: "+2348031110012", area: "Lekki", address: "Lekki Free Trade Zone", balance: K(133500), verified: true,
      services: [
        { name: "Warehouse Link — FTZ", type: "PPPOE", nas: "NAS-LKK-01", status: "ACTIVE", identity: "ravilog.lkk1", subs: [
          { product: pSme50, status: "ACTIVE", started: 24, expiresIn: 6, usedGb: 2240, autoRenew: true, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Bunmi Oladipo", type: "RESIDENTIAL", email: "bunmi.o@gmail.com", phone: "+2348031110013", area: "Surulere", address: "Bode Thomas, Surulere", balance: K(1100), verified: true, status: "SUSPENDED",
      services: [
        { name: "Home Fibre — Bode Thomas", type: "PPPOE", nas: "NAS-IKE-01", status: "SUSPENDED", identity: "bunmi.srl1", subs: [
          { product: pHomeLite, status: "SUSPENDED", started: 15, expiresIn: 15, usedGb: 210, source: "WALLET" },
        ] },
      ],
    },
    {
      name: "Ifeanyi Chukwu", type: "RESIDENTIAL", email: "ifeanyi.c@gmail.com", phone: "+2348031110014", area: "Lekki", address: "Chevron Drive, Lekki", balance: K(9800), verified: true,
      services: [
        { name: "Home Fibre — Chevron", type: "PPPOE", nas: "NAS-LKK-01", status: "ACTIVE", identity: "ifeanyi.lkk2", subs: [
          { product: pHomePro, status: "ACTIVE", started: 10, expiresIn: 20, usedGb: 380, autoRenew: true, promoGb: 5, source: "WALLET" },
        ] },
      ],
    },
  ];

  let redeemedVoucherCursor = 2; // dayRedeemedCodes index for later redemption links
  const createdAccounts: Record<string, string> = {};
  const activeSubs: { id: string; serviceId: string; nasId: string; username: string; product: any; usedGb: number; restricted?: boolean }[] = [];

  for (const c of customers) {
    const cust = await db.customer.create({
      data: { code: custCode(), name: c.name, type: c.type, email: c.email, phone: c.phone, address: c.address, area: c.area, status: c.status ?? "ACTIVE", verifiedEmail: c.verified ?? false, verifiedPhone: c.verified ?? false },
    });
    const acct = await db.customerAccount.create({ data: { accountNumber: acctCode(), customerId: cust.id, status: c.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE" } });
    createdAccounts[c.name] = acct.id;
    const wallet = await db.wallet.create({ data: { customerAccountId: acct.id, balance: c.balance, totalFunded: c.balance + K(10000), totalSpent: K(10000) } });
    if (c.balance > 0) {
      await db.walletLedger.create({ data: { walletId: wallet.id, direction: "CREDIT", amount: c.balance + K(10000), balanceAfter: c.balance + K(10000), type: "FUNDING", reference: ledRef(), note: "Wallet funding via Paystack", createdAt: daysAgo(30) } });
      await db.walletLedger.create({ data: { walletId: wallet.id, direction: "DEBIT", amount: K(10000), balanceAfter: c.balance, type: "PURCHASE", reference: ledRef(), note: "Subscription purchases", createdAt: daysAgo(ri(3, 20)) } });
    }
    for (const s of c.services) {
      const nas = s.nas === "NAS-LKK-01" ? nasLkk : s.nas === "NAS-IKE-01" ? nasIke : nasAja;
      const svc = await db.service.create({
        data: { code: svcCode(), customerAccountId: acct.id, type: s.type, name: s.name, locationText: `${c.address}, ${c.area}`, nasDeviceId: nas.id, networkIdentity: s.identity, status: s.status, installedAt: s.status === "PENDING_INSTALL" ? null : daysAgo(60) },
      });
      for (const sp of s.subs) {
        const voucher = sp.voucherCode
          ? await db.voucher.findFirst({ where: { code: { startsWith: sp.voucherCode.split("-").slice(0, 2).join("-") }, status: "REDEEMED" }, orderBy: { createdAt: "asc" } }).then((v) => v) ?? null
          : null;
        const sub = await db.subscription.create({
          data: {
            reference: subRef(), customerAccountId: acct.id, serviceId: svc.id, productId: sp.product.id,
            status: sp.status, source: sp.source ?? "WALLET",
            purchaseTime: daysAgo((sp.started ?? 1) + 2),
            scheduledActivationTime: sp.activateIn ? hoursAhead(sp.activateIn * 24) : null,
            activationTime: ["ACTIVE", "EXPIRED", "SUSPENDED"].includes(sp.status) ? daysAgo(sp.started) : null,
            expiryTime: sp.expiresIn !== undefined ? daysAhead(sp.expiresIn) : sp.activateIn ? hoursAhead(sp.activateIn * 24 + (sp.product.validityHours ?? 24)) : null,
            autoRenew: sp.autoRenew ?? false,
            dataAllowanceMb: sp.product.dataAllowanceMb,
            dataUsedMb: sp.usedGb ? sp.usedGb * GB : 0,
            downloadUsedMb: sp.usedGb ? sp.usedGb * GB * 0.78 : 0,
            uploadUsedMb: sp.usedGb ? sp.usedGb * GB * 0.22 : 0,
            fupPolicyId: sp.product.fupPolicyId ?? null,
            fupState: sp.fupRestricted ? "RESTRICTED" : sp.product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
            promoDataMb: (sp.promoGb ?? 0) * GB,
            promoDataUsedMb: sp.promoGb ? sp.promoGb * GB * 0.4 : 0,
            priceAtPurchase: sp.product.retailPrice,
            speedSnapshotDl: sp.product.downloadKbps,
            speedSnapshotUl: sp.product.uploadKbps,
            voucherId: voucher?.id ?? null,
          },
        });
        if (voucher) {
          await db.subscriptionEvent.create({ data: { subscriptionId: sub.id, event: "PURCHASED", toStatus: "ACTIVE", actor: "VOUCHER_REDEMPTION", note: `Voucher ${voucher.code} redeemed`, createdAt: daysAgo(sp.started) } });
        }
        await db.subscriptionEvent.create({
          data: { subscriptionId: sub.id, event: ["ACTIVE"].includes(sp.status) ? "ACTIVATED" : sp.status === "SCHEDULED" ? "SCHEDULED" : sp.status === "PENDING_PAYMENT" ? "PURCHASED" : sp.status, toStatus: sp.status, actor: "system", createdAt: daysAgo((sp.started ?? 1) + 1) },
        });
        if (sp.status === "ACTIVE" && s.status !== "SUSPENDED") {
          activeSubs.push({ id: sub.id, serviceId: svc.id, nasId: nas.id, username: s.identity, product: sp.product, usedGb: sp.usedGb ?? 0, restricted: sp.fupRestricted });
        }
        if (sp.fupRestricted) {
          await db.fUPCounter.create({
            data: { subscriptionId: sub.id, fupPolicyId: fupHome.id, periodKey: periodKey(now), usedMb: sp.usedGb * GB, state: "RESTRICTED", notifiedLevels: JSON.stringify([50, 75, 90, 100]), lastEvaluatedAt: minsAgo(11) },
          });
          for (const lvl of [50, 75, 90, 100]) {
            await db.fupEvent.create({ data: { policyId: fupHome.id, subscriptionId: sub.id, type: lvl === 100 ? "ENFORCEMENT_APPLIED" : "THRESHOLD_NOTIFIED", detail: `${lvl}% of FUP-HOME-FAIR reached`, createdAt: daysAgo(lvl === 100 ? 0.2 : lvl === 90 ? 1 : 3) } });
          }
          await db.notification.create({ data: { audienceType: "CUSTOMER", customerAccountId: acct.id, channel: "IN_APP", template: "FUP_100", title: "Fair usage limit reached", body: "You have reached your monthly fair usage limit. Speed is now reduced to 5Mbps until your cycle resets.", status: "SENT", dedupeKey: `FUP-100-${sub.id}`, relatedType: "SUBSCRIPTION", relatedId: sub.id, createdAt: minsAgo(240) } });
        }
        if (sp.renewalRisk) {
          await db.subscriptionEvent.create({ data: { subscriptionId: sub.id, event: "RENEWAL_FAILED", fromStatus: "ACTIVE", toStatus: "ACTIVE", actor: "renewal-processor", note: "Insufficient wallet funds for full renewal amount (BR-010)", correlationId: "seed-renewal-1", createdAt: hoursAgo(5) } });
          await db.notification.create({ data: { audienceType: "CUSTOMER", customerAccountId: acct.id, channel: "IN_APP", template: "RENEWAL_FAILED", title: "Auto-renewal needs funding", body: "Your Home Plus 20Mbps renewal is due in 2 days but your wallet balance is below the full amount. Fund your wallet to avoid service interruption.", status: "SENT", dedupeKey: `REN-FAIL-${sub.id}`, relatedType: "SUBSCRIPTION", relatedId: sub.id, createdAt: hoursAgo(5) } });
        }
      }
    }
  }

  // Duplicate detection demo (FR-CUS-008)
  const tunde = await db.customer.findFirst({ where: { name: "Tunde Salami" } });
  const bunmi = await db.customer.findFirst({ where: { name: "Bunmi Oladipo" } });
  if (tunde && bunmi) {
    await db.customerDuplicate.create({ data: { primaryId: tunde.id, duplicateId: bunmi.id, matchRule: "NAME_PHONE_FUZZY" } });
  }

  // RADIUS sessions for active subscriptions
  let sessIdx = 0;
  for (const s of activeSubs.slice(0, 9)) {
    sessIdx++;
    const started = minsAgo(ri(35, 280));
    const sess = await db.radiusSession.create({
      data: {
        sessionKey: `sess-${periodKey(now)}-${String(sessIdx).padStart(4, "0")}`, subscriptionId: s.id, serviceId: s.serviceId, username: s.username,
        nasDeviceId: s.nasId, framedIp: `10.30.${ri(1, 250)}.${ri(2, 250)}`, status: "ACTIVE", startedAt: started, lastUpdateAt: minsAgo(ri(1, 5)), sessionTimeSec: Math.round((now.getTime() - started.getTime()) / 1000),
        inputOctetsMb: s.usedGb * 1024 * 0.004, outputOctetsMb: s.usedGb * 1024 * 0.012,
      },
    });
    await db.radiusAccounting.create({ data: { sessionId: sess.id, eventType: "START", acctUniqueId: sess.sessionKey, reportedAt: started, sessionTimeSec: 0 } });
    const interims = ri(2, 5);
    for (let i = 1; i <= interims; i++) {
      await db.radiusAccounting.create({
        data: { sessionId: sess.id, eventType: "INTERIM", acctUniqueId: sess.sessionKey, inputOctetsMb: s.usedGb * 1024 * 0.004 * (i / (interims + 1)), outputOctetsMb: s.usedGb * 1024 * 0.012 * (i / (interims + 1)), sessionTimeSec: 300 * i, reportedAt: new Date(started.getTime() + 300000 * i), anomaly: i === 2 ? "OUT_OF_ORDER" : null },
      });
    }
  }

  // ---------- Payments ----------
  const acctOf = (name: string) => createdAccounts[name];
  const payments: any[] = [
    { acct: "Adebayo Johnson", provider: "PAYSTACK", amount: K(25000), status: "SUCCESSFUL", purpose: "WALLET_FUNDING", ago: 22, confirmed: true },
    { acct: "Chiamaka Nwosu", provider: "FLUTTERWAVE", amount: K(15000), status: "SUCCESSFUL", purpose: "WALLET_FUNDING", ago: 18, confirmed: true },
    { acct: "Zenith Freight Ltd", provider: "BANK_TRANSFER", amount: K(500000), status: "SUCCESSFUL", purpose: "WALLET_FUNDING", ago: 15, confirmed: true },
    { acct: "Kelechi Obi", provider: "PAYSTACK", amount: K(25000), status: "SUCCESSFUL", purpose: "WALLET_FUNDING", ago: 9, confirmed: true },
    { acct: "Mama T Catering", provider: "PAYSTACK", amount: K(15000), status: "PENDING", purpose: "WALLET_FUNDING", ago: 0.2, confirmed: false },
    { acct: "Seun Adesanya", provider: "FLUTTERWAVE", amount: K(15000), status: "FAILED", purpose: "WALLET_FUNDING", ago: 1, confirmed: false, failure: "Customer abandoned checkout" },
    { acct: "Halima Bello", provider: "PAYSTACK", amount: K(8500), status: "EXPIRED", purpose: "WALLET_FUNDING", ago: 6, confirmed: false, failure: "Not completed within 30 minutes" },
    { acct: "Ravi Logistics Ltd", provider: "BANK_TRANSFER", amount: K(250000), status: "SUCCESSFUL", purpose: "WALLET_FUNDING", ago: 5, confirmed: true },
    { acct: "Ifeanyi Chukwu", provider: "PAYSTACK", amount: K(25000), status: "SUCCESSFUL", purpose: "WALLET_FUNDING", ago: 4, confirmed: true },
    { acct: "Eko Digital Hub", provider: "FLUTTERWAVE", amount: K(45000), status: "REFUNDED", purpose: "WALLET_FUNDING", ago: 25, confirmed: true, failure: "Duplicate funding reversed after reconciliation" },
  ];
  for (const p of payments) {
    await db.payment.create({
      data: {
        reference: payRef(), provider: p.provider, providerRef: `${p.provider.toLowerCase()}-${randomBytes(6).toString("hex")}`,
        customerAccountId: acctOf(p.acct), amount: p.amount, purpose: p.purpose, status: p.status,
        idempotencyKey: `seed-${p.acct}-${p.ago}`, failureReason: p.failure ?? null,
        initiatedAt: hoursAgo(p.ago * 24), confirmedAt: p.confirmed ? hoursAgo(p.ago * 24 - 0.05) : null,
      },
    });
  }

  // ---------- Promotions ----------
  const promoNov = await db.promotion.create({
    data: { code: "PROMO-NOV-WELCOME", name: "November Welcome Boost", description: "5GB complimentary data for new Home plan activations this November.", status: "ACTIVE", eligibilityJson: JSON.stringify({ customerTypes: ["RESIDENTIAL"], areas: [], minTenureDays: 0 }), entitlementType: "DATA", entitlementJson: JSON.stringify({ dataMb: 5 * GB, validityDays: 14 }), startsAt: daysAgo(10), endsAt: daysAhead(13), maxRedemptions: 50, allocatedCount: 24, budgetKobo: null, approvalRequired: false, createdBy: "Amaka Eze" },
  });
  const promoFestive = await db.promotion.create({
    data: { code: "PROMO-DEC-FLASH", name: "December Festive Flash", description: "Combined speed+data boost for the festive season. Requires Marketing Director approval (bulk grant).", status: "DRAFT", eligibilityJson: JSON.stringify({ customerTypes: ["RESIDENTIAL", "SME"], areas: ["Lekki", "Ikeja"], minTenureDays: 90 }), entitlementType: "COMBINED", entitlementJson: JSON.stringify({ dataMb: 25 * GB, speedKbps: 10240, validityDays: 7 }), startsAt: daysAhead(14), endsAt: daysAhead(31), maxRedemptions: 500, allocatedCount: 0, budgetKobo: K(2000000), approvalRequired: true, createdBy: "Amaka Eze" },
  });
  const ifeanyiAcct = acctOf("Ifeanyi Chukwu");
  const ifeanyiSub = await db.subscription.findFirst({ where: { customerAccountId: ifeanyiAcct, status: "ACTIVE" } });
  await db.promotionalEntitlement.create({
    data: { promotionId: promoNov.id, customerAccountId: ifeanyiAcct, subscriptionId: ifeanyiSub?.id, entitlementType: "DATA", dataMbGranted: 5 * GB, dataMbUsed: 2 * GB, status: "ACTIVE", grantedBy: "AUTO", grantedAt: daysAgo(10), expiresAt: daysAhead(4) },
  });
  await db.subscription.update({ where: { id: ifeanyiSub!.id }, data: { promotionId: promoNov.id } });

  // ---------- Support tickets ----------
  const tickets = [
    { acct: "Kelechi Obi", subject: "Speed reduced since yesterday", category: "CONNECTIVITY", priority: "HIGH", status: "IN_PROGRESS", assigned: "Ngozi Balogun", ago: 26,
      messages: [["CUSTOMER", "My internet became very slow since yesterday evening. I pay for 40Mbps but speedtest shows less than 5Mbps.", false], ["STAFF", "I can see your account hit the 1TB fair usage threshold this month, so speed is reduced to 5Mbps until your cycle resets on the 2nd. I can share usage details.", true], ["STAFF", "Explained FUP policy to customer and shared cycle reset date. Customer acknowledged.", false]] },
    { acct: "Seun Adesanya", subject: "Renewal failed - card issue?", category: "BILLING", priority: "HIGH", status: "ESCALATED", assigned: "Ibrahim Musa", ago: 5,
      messages: [["CUSTOMER", "I got a message that my renewal failed. My wallet should have money.", false], ["STAFF", "Checked wallet: balance is ₦300, renewal needs ₦15,000. Explained funding requirement.", true], ["STAFF", "Escalating to Support Manager for retention gesture approval.", true]] },
    { acct: "Folake Adeyemi", subject: "Installation appointment confirmation", category: "INSTALLATION", priority: "MEDIUM", status: "OPEN", assigned: null, ago: 8,
      messages: [["CUSTOMER", "Good morning, I want to confirm the engineer visit for tomorrow. My subscription shows scheduled.", false]] },
    { acct: "Zenith Freight Ltd", subject: "Monthly uptime report request", category: "ACCOUNT", priority: "LOW", status: "IN_PROGRESS", assigned: "Ngozi Balogun", ago: 30,
      messages: [["CUSTOMER", "Please share the October uptime and usage report for our dedicated link.", false], ["STAFF", "Compiling the report from RADIUS accounting data. Will deliver within 24h.", false]] },
    { acct: "Eko Digital Hub", subject: "Second office link suspended", category: "CONNECTIVITY", priority: "URGENT", status: "RESOLVED", assigned: "Ngozi Balogun", ago: 55,
      messages: [["CUSTOMER", "Our studio backup link is down.", false], ["STAFF", "The Weekly Surf plan on that link expired on the 3rd. Renewal options shared; customer will redeem a voucher.", true], ["STAFF", "Customer informed; ticket resolved.", false]] },
    { acct: "Chiamaka Nwosu", subject: "Invoice for October", category: "BILLING", priority: "LOW", status: "CLOSED", assigned: "Ngozi Balogun", ago: 70,
      messages: [["CUSTOMER", "Can I get an invoice for my October payment?", false], ["STAFF", "Invoice sent to your email. Closing ticket.", false]] },
    { acct: null, subject: "Agent enquiry: wholesale price list update", category: "OTHER", priority: "MEDIUM", status: "OPEN", assigned: null, ago: 12,
      messages: [["CUSTOMER", "FreedomNet Hub requesting updated wholesale prices for Day Pass bundles.", false]] },
  ];
  for (const t of tickets) {
    const ticket = await db.supportTicket.create({
      data: { reference: tktRef(), customerAccountId: t.acct ? acctOf(t.acct) : null, subject: t.subject, category: t.category, priority: t.priority, status: t.status, assignedToId: t.assigned ? staffIds[t.assigned] : null, slaDueAt: hoursAhead(t.priority === "URGENT" ? 4 : t.priority === "HIGH" ? 8 : 24), createdAt: hoursAgo(t.ago), resolvedAt: t.status === "RESOLVED" || t.status === "CLOSED" ? hoursAgo(t.ago - 2) : null },
    });
    let ago = t.ago;
    for (const msg of t.messages) {
      const [authorType, body, internal] = msg as [string, string, boolean?];
      await db.ticketMessage.create({ data: { ticketId: ticket.id, authorType, authorName: authorType === "CUSTOMER" ? (t.acct ?? "Agent enquiry") : "Ngozi Balogun", body, internal: internal ?? false, createdAt: hoursAgo(Math.max(ago, 0.5)) } });
      ago -= 1;
    }
  }

  // ---------- Notifications ----------
  const notifs = [
    { for: "Adebayo Ogundimu", title: "Payment reconciliation exception", body: "Duplicate funding detected for Eko Digital Hub — reversed automatically after FR-PAY-004 idempotency check.", type: "PAYMENT" },
    { for: "Tunde Bakare", title: "NAS-AJA-01 in maintenance", body: "Ajah Edge router has been in maintenance for 3 hours. 4 subscriber sessions are queueing.", type: "SUBSCRIPTION" },
    { for: "Chinedu Okafor", title: "Pending payment reminder", body: "PAY-000005 (Mama T Catering, ₦15,000) will expire in 10 minutes if not completed.", type: "PAYMENT" },
    { for: "Amaka Eze", title: "Promotion halfway milestone", body: "November Welcome Boost has allocated 24 of 50 grants. Redemption rate trending at 62%.", type: "PROMOTION" },
    { for: "Ibrahim Musa", title: "Ticket escalated to you", body: "TKT-0002 (Seun Adesanya, renewal failure) escalated for retention gesture approval.", type: "TICKET" },
  ] as const;
  for (const n of notifs) {
    await db.notification.create({ data: { audienceType: "STAFF", userId: staffIds[n.for], channel: "IN_APP", title: n.title, body: n.body, status: "SENT", relatedType: n.type, createdAt: hoursAgo(ri(1, 20)) } });
  }

  // ---------- Notification templates ----------
  const templates: [string, string, string, string][] = [
    ["WALLET_FUNDED", "IN_APP", "Wallet funded", "Your wallet was credited with {amount}. New balance: {balance}."],
    ["RENEWAL_SUCCESS", "IN_APP", "Subscription renewed", "Your {product} plan was renewed until {expiry}."],
    ["RENEWAL_FAILED", "IN_APP", "Auto-renewal needs funding", "Your {product} renewal is due on {expiry} but your wallet balance is {balance}. Fund your wallet to avoid interruption."],
    ["FUP_75", "IN_APP", "75% of fair usage reached", "You have used 75% of your monthly fair usage allowance."],
    ["FUP_90", "SMS", "90% of fair usage reached", "You have used 90% of your monthly allowance. Speed will reduce at 100%."],
    ["FUP_100", "IN_APP", "Fair usage limit reached", "Speed reduced per fair usage policy until cycle reset on {reset_date}."],
    ["VOUCHER_REDEEMED", "IN_APP", "Voucher activated", "Your {product} access is active until {expiry}."],
    ["PAYMENT_EXPIRED", "IN_APP", "Payment window expired", "Your payment reference {reference} expired. Please initiate a new payment."],
  ];
  for (const [code, channel, subject, body] of templates) {
    await db.notificationTemplate.create({ data: { code, channel, subject, body } });
  }

  // ---------- Advertising ----------
  // camp1 is the demo campaign that actually SERVES (RUNBOOK §43): in-window
  // from the moment the seed runs and carrying real creative text, so the
  // /hotspot banner and the /portal AdSlot have something to show. No
  // cpmKobo set → derived spend stays 0 → budget never blocks the demo.
  // targetUrl/creativeImageUrl stay null honestly — invented URLs would 404.
  const adv1 = await db.advertiser.create({ data: { name: "TechWave Media", contactEmail: "ads@techwave.ng", status: "ACTIVE" } });
  const adv2 = await db.advertiser.create({ data: { name: "Lagos Eats Delivery", contactEmail: "grow@lagoseats.ng", status: "PROSPECT" } });
  const camp1 = await db.advertisingCampaign.create({ data: { advertiserId: adv1.id, name: "December Gadget Fair", status: "LIVE", startsAt: daysAgo(1), endsAt: daysAhead(28), budgetKobo: K(1500000), notes: "Captive portal banner + app tile" } });
  await db.advertisementPlacement.create({ data: { campaignId: camp1.id, surface: "CAPTIVE_PORTAL", name: "Portal Leaderboard 970x250", status: "ACTIVE", creativeTitle: "December Gadget Fair", creativeBody: "Up to 40% off routers and mesh nodes at TechWave stores — this December only.", approvedBy: "system", approvedAt: new Date(), impressions: 48210, clicks: 1290 } });
  await db.advertisementPlacement.create({ data: { campaignId: camp1.id, surface: "CUSTOMER_APP", name: "App Home Tile", status: "ACTIVE", creativeTitle: "TechWave Gadget Fair", creativeBody: "Sponsored: upgrade your home network this December — up to 40% off routers and mesh nodes.", approvedBy: "system", approvedAt: new Date(), impressions: 21450, clicks: 642 } });
  const camp2 = await db.advertisingCampaign.create({ data: { advertiserId: adv2.id, name: "Restaurant Week Awareness", status: "PENDING_APPROVAL", startsAt: daysAhead(21), endsAt: daysAhead(35), budgetKobo: K(400000) } });
  await db.advertisementPlacement.create({ data: { campaignId: camp2.id, surface: "SMS_FOOTER", name: "SMS Footer Text", impressions: 0, clicks: 0 } });

  // ---------- Audit trail ----------
  const audits: [string, string, string, string, string, number][] = [
    ["Adebayo Ogundimu", "ROLE_MATRIX_SEEDED", "Role", "system", "Initial RBAC matrix provisioned", 30],
    ["Amaka Eze", "PROMOTION_CREATE", "Promotion", promoNov.id, "Created November Welcome Boost", 10],
    ["Chinedu Okafor", "PAYMENT_REVERSED", "Payment", "PAY-000010", "Duplicate funding reversed after reconciliation", 25],
    ["Tunde Bakare", "NAS_MAINTENANCE", "NASDevice", nasAja.id, "Scheduled fibre splice maintenance window", 3],
    ["Funmi Adeleke", "AGENT_ONBOARDED", "Agent", ag2.id, "SwiftLink Digital approved for Surulere channel", 12],
    ["Yusuf Abdulkarim", "AGENT_LIMIT_REVIEW", "Agent", ag1.id, "Monthly purchase limit reviewed — kept at ₦5,000,000", 6],
  ] as const;
  for (const [actor, action, entityType, entityId, note, ago] of audits) {
    await db.auditLog.create({ data: { actorType: "STAFF", actorId: staffIds[actor], actorName: actor, action, entityType, entityId, afterJson: JSON.stringify({ note }), source: "admin_console", createdAt: hoursAgo(ago) } });
  }

  // ---------- Summary ----------
  const counts = {
    users: await db.user.count(), roles: await db.role.count(), permissions: await db.permission.count(),
    customers: await db.customer.count(), accounts: await db.customerAccount.count(), services: await db.service.count(),
    subscriptions: await db.subscription.count(), products: await db.product.count(), wallets: await db.wallet.count(),
    ledger: await db.walletLedger.count(), payments: await db.payment.count(), agents: await db.agent.count(),
    vouchers: await db.voucher.count(), batches: await db.voucherBatch.count(), promotions: await db.promotion.count(),
    fupPolicies: await db.fUPPolicy.count(), nas: await db.nASDevice.count(), sessions: await db.radiusSession.count(),
    accounting: await db.radiusAccounting.count(), tickets: await db.supportTicket.count(), notifications: await db.notification.count(),
    auditLogs: await db.auditLog.count(), advertisers: await db.advertiser.count(), settings: await db.systemSetting.count(),
  };
  console.log("Seed complete:", JSON.stringify(counts, null, 2));
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => db.$disconnect());
