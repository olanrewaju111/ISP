// Isolated verification that the deploy stage's Prisma client can load and
// query WITHOUT any parent node_modules (simulates the cloud /app layout).
const { PrismaClient } = require("/tmp/isotest/app/node_modules/.prisma/client/index.js");
const c = new PrismaClient({
  datasources: { db: { url: "file:/tmp/isotest/probe.db?connection_limit=1&socket_timeout=60" } },
});
c.$queryRaw`SELECT 1 AS one`
  .then((r) => {
    console.log("construct+query OK:", String(r[0]?.one));
    return c.$disconnect();
  })
  .then(() => process.exit(0))
  .catch((e) => {
    console.log("FAILED:", e.message.split("\n")[0]);
    process.exit(1);
  });
