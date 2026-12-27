// Inspect lab seed state before RADIUS verification (dev tooling)
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const svc = await db.service.findUnique({
  where: { networkIdentity: "abayoj.lek1" },
  include: {
    account: { include: { customer: { select: { status: true, name: true } } } },
    subscriptions: { select: { id: true, status: true, activationTime: true, expiryTime: true, dataUsedMb: true, fupState: true, product: { select: { code: true, downloadKbps: true, uploadKbps: true } } } },
  },
});
if (!svc) { console.log("NO SERVICE abayoj.lek1"); } else {
  console.log(`service ${svc.code} status=${svc.status} radiusSecret=${svc.radiusSecret ? "set" : "MISSING"}`);
  console.log(`customer ${svc.account.customer.name} status=${svc.account.customer.status} | account=${svc.account.status}`);
  for (const s of svc.subscriptions) {
    console.log(`  sub ${s.id.slice(0, 8)} status=${s.status} exp=${s.expiryTime?.toISOString?.() ?? "-"} used=${s.dataUsedMb}MB fup=${s.fupState} product=${s.product.code} ${s.product.downloadKbps}k/${s.product.uploadKbps}k`);
  }
}
const vouchers = await db.voucher.findMany({ where: { subscription: { status: "ACTIVE" } }, take: 3, select: { code: true, status: true, expiresAt: true } });
for (const v of vouchers) console.log(`voucher ${v.code} status=${v.status} exp=${v.expiresAt?.toISOString?.() ?? "-"}`);
const portal = await db.customerPortalUser.findUnique({ where: { email: "demo.customer@heedfx.test" }, select: { email: true, contactVerified: true, customerAccountId: true } });
console.log("portal user:", portal ? `${portal.email} verified=${portal.contactVerified}` : "MISSING");
const nas = await db.nASDevice.findMany({ take: 5, select: { code: true, status: true, interimIntervalSec: true } });
for (const n of nas) console.log(`nas ${n.code} status=${n.status} interim=${n.interimIntervalSec ?? "-"}`);
await db.$disconnect();
