// Privacy-safe captive-portal lifecycle diagnostic (Runbook §21 evidence).
// Usage: bun scripts/dev/verify-hotspot-state.ts <mac> <voucherCode>
import { PrismaClient } from "../../src/lib/prisma-client";

const db = new PrismaClient();

async function main() {
  const mac = process.argv[2] ?? "";
  const code = process.argv[3] ?? "";
  const compactMac = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
  if (!/^[A-F0-9]{12}$/.test(compactMac) || !code) {
    console.error("Usage: bun scripts/dev/verify-hotspot-state.ts <valid-mac> <voucherCode>");
    process.exitCode = 1;
    return;
  }
  const identity = compactMac.match(/.{2}/g)!.join(":");

  const svc = await db.service.findUnique({
    where: { networkIdentity: identity },
    select: {
      type: true,
      status: true,
      account: { select: { customer: { select: { type: true, status: true } } } },
      subscriptions: {
        orderBy: { activationTime: "desc" },
        take: 2,
        select: {
          status: true,
          source: true,
          activationTime: true,
          expiryTime: true,
          dataUsedMb: true,
          product: { select: { name: true } },
        },
      },
    },
  });

  if (!svc) {
    console.log(JSON.stringify({ found: false }));
    return;
  }

  const [voucher, sessions, audits] = await Promise.all([
    db.voucher.findUnique({
      where: { code },
      select: {
        status: true,
        retailPrice: true,
        redeemedAt: true,
        expiresAt: true,
        subscription: { select: { status: true, expiryTime: true } },
      },
    }),
    db.radiusSession.findMany({
      where: { username: code },
      select: {
        status: true,
        startedAt: true,
        stoppedAt: true,
        sessionTimeSec: true,
        inputOctetsMb: true,
        outputOctetsMb: true,
      },
    }),
    db.auditLog.findMany({
      where: { action: { in: ["HOTSPOT_CONNECT", "HOTSPOT_RECONNECT"] } },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { action: true, createdAt: true },
    }),
  ]);

  // Deliberately omit MAC, voucher code, customer names/codes, subscription
  // references, RADIUS session keys, database IDs and audit payloads.
  console.log(JSON.stringify({
    found: true,
    walkinCustomer: svc.account?.customer
      ? { type: svc.account.customer.type, status: svc.account.customer.status }
      : null,
    deviceService: { type: svc.type, status: svc.status },
    latestSubscriptions: svc.subscriptions.map((s) => ({
      status: s.status,
      product: s.product.name,
      source: s.source,
      activatedAt: s.activationTime,
      expiresAt: s.expiryTime,
      dataUsedMb: s.dataUsedMb,
    })),
    voucher: voucher ? {
      status: voucher.status,
      retailPrice: voucher.retailPrice,
      redeemedAt: voucher.redeemedAt,
      expiresAt: voucher.expiresAt,
      subscription: voucher.subscription,
    } : null,
    radiusSessions: sessions,
    recentHotspotAudits: audits,
  }, null, 2));
}

main()
  .catch((error) => {
    console.error("Hotspot state diagnostic failed:", error instanceof Error ? error.name : "unknown");
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
