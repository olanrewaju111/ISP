// Print the captive-portal end-to-end state for one device + code (dev tooling
// only — Runbook §21 evidence). Usage:
//   bun scripts/dev/verify-hotspot-state.ts <mac> <voucherCode>
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const mac = process.argv[2];
const code = process.argv[3];
if (!mac || !code) {
  console.log("usage: bun scripts/dev/verify-hotspot-state.ts <mac> <voucherCode>");
  process.exit(1);
}
const identity = mac.replace(/[:.\-\s]/g, "").toUpperCase().match(/.{2}/g)!.join(":");

const svc = await db.service.findUnique({
  where: { networkIdentity: identity },
  include: { account: { include: { customer: true } }, subscriptions: { orderBy: { activationTime: "desc" }, take: 2, include: { product: { select: { code: true, name: true } } } } },
});
if (!svc) { console.log("no walk-in service for", identity); process.exit(0); }

const voucher = await db.voucher.findUnique({
  where: { code },
  select: { code: true, status: true, retailPrice: true, redeemedAt: true, expiresAt: true, subscription: { select: { reference: true, status: true, expiryTime: true } } },
});

const sessions = await db.radiusSession.findMany({
  where: { username: code },
  select: { sessionKey: true, status: true, startedAt: true, stoppedAt: true, sessionTimeSec: true, inputOctetsMb: true, outputOctetsMb: true, subscriptionId: true, serviceId: true },
});
const audits = await db.auditLog.findMany({
  where: { action: { in: ["HOTSPOT_CONNECT", "HOTSPOT_RECONNECT"] } },
  orderBy: { createdAt: "desc" },
  take: 5,
  select: { action: true, createdAt: true, afterJson: true },
});

console.log(JSON.stringify({
  walkinCustomer: { code: svc.account.customer.code, name: svc.account.customer.name, type: svc.account.customer.type, status: svc.account.customer.status },
  deviceService: { code: svc.code, type: svc.type, status: svc.status, networkIdentity: svc.networkIdentity, name: svc.name, location: svc.locationText },
  latestSubscriptions: svc.subscriptions.map((s) => ({ reference: s.reference, status: s.status, product: s.product.name, source: s.source, activatedAt: s.activationTime, expiresAt: s.expiryTime, dataUsedMb: s.dataUsedMb })),
  voucher: voucher ? { ...voucher, subscription: voucher.subscription ? { reference: voucher.subscription.reference, status: voucher.subscription.status, expiryTime: voucher.subscription.expiryTime } : null } : null,
  radiusSessions: sessions,
  recentHotspotAudits: audits,
}, null, 2));
await db.$disconnect();
