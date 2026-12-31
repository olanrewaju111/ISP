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
if (!svc) { console.log(JSON.stringify({
  found: true,
  walkinCustomer: { type: svc.account.customer.type, status: svc.account.customer.status },
  deviceService: { type: svc.type, status: svc.status },
  latestSubscriptions: svc.subscriptions.map((s) => ({ status: s.status, product: s.product.name, source: s.source, activatedAt: s.activationTime, expiresAt: s.expiryTime, dataUsedMb: s.dataUsedMb })),
  voucher: voucher ? { status: voucher.status, retailPrice: voucher.retailPrice, redeemedAt: voucher.redeemedAt, expiresAt: voucher.expiresAt, subscription: voucher.subscription ? { status: voucher.subscription.status, expiryTime: voucher.subscription.expiryTime } : null } : null,
  radiusSessions: sessions,
  recentHotspotAudits: audits,
}, null, 2));
await db.$disconnect();
