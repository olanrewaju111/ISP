import { PrismaClient } from "../../src/lib/prisma-client";

const db = new PrismaClient();

async function main() {
  const walkinCustomer = await db.customer.findUnique({
    where: { code: "HFX-C-HOTSPOT" },
    include: { account: true },
  });
  if (!walkinCustomer?.account) {
    console.log("No walk-in account exists; nothing to repair.");
    return;
  }

  const walkinAccountId = walkinCustomer.account.id;
  let servicesRepaired = 0;
  let subscriptionsRepaired = 0;

  const realOwnedServices = await db.service.findMany({
    where: { type: "HOTSPOT", customerAccountId: { not: walkinAccountId } },
    select: { id: true, customerAccountId: true },
  });

  for (const service of realOwnedServices) {
    const result = await db.subscription.updateMany({
      where: { serviceId: service.id, customerAccountId: walkinAccountId },
      data: { customerAccountId: service.customerAccountId },
    });
    if (result.count > 0) {
      servicesRepaired++;
      subscriptionsRepaired += result.count;
      await db.auditLog.create({
        data: {
          actorType: "SYSTEM",
          actorName: "hotspot-ownership-repair",
          action: "HOTSPOT_ACCOUNT_OWNERSHIP_REPAIR",
          entityType: "Service",
          entityId: service.id,
          afterJson: JSON.stringify({
            customerAccountId: service.customerAccountId,
            subscriptionsReparented: result.count,
          }),
          source: "maintenance_repair",
        },
      });
    }
  }

  console.log(`Services repaired: ${servicesRepaired}`);
  console.log(`Subscriptions reparented: ${subscriptionsRepaired}`);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => db.$disconnect());
