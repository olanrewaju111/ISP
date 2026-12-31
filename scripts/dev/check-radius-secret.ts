import { PrismaClient } from "../../src/lib/prisma-client";

const db = new PrismaClient();

try {
  const service = await db.service.findUnique({
    where: { networkIdentity: "abayoj.lek1" },
    select: { radiusSecret: true, status: true },
  });

  // Never print the RADIUS shared secret, even from a development diagnostic.
  console.log(JSON.stringify({
    found: Boolean(service),
    status: service?.status ?? null,
    radiusSecretConfigured: Boolean(service?.radiusSecret),
  }));
} finally {
  await db.$disconnect();
}
