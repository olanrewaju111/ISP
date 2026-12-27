// One-off: backfill the advertising RBAC rows that databases seeded before
// commit 367ea92 are missing — the four-eyes approval fix needs them.
//  - upsert three permissions: promotions.read (MARKETING),
//    advertising.read / advertising.write (ADVERTISING)
//  - grant all three to MARKETING_MANAGER and SUPER_ADMIN
// Idempotent — safe to re-run. Works against SQLite (dev) and PostgreSQL
// (prod): point DATABASE_URL at the target database.
// Usage: bun scripts/dev/enable-advertising-rbac.ts
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const perms: [string, string, string, string][] = [
  ["promotions.read", "MARKETING", "read", "View promotions"],
  ["advertising.read", "ADVERTISING", "read", "View advertisers, campaigns & creatives"],
  ["advertising.write", "ADVERTISING", "write", "Manage advertising & approve creatives"],
];
const roles = ["MARKETING_MANAGER", "SUPER_ADMIN"];

async function main() {
  const permIds: Record<string, string> = {};
  for (const [code, module, action, description] of perms) {
    const p = await db.permission.upsert({
      where: { code },
      create: { code, module, action, description },
      update: { module, action, description }, // keep metadata in sync with seed.ts
    });
    permIds[code] = p.id;
    console.log(`permission ready: ${code} (${module}/${action})`);
  }

  for (const roleCode of roles) {
    const role = await db.role.findUnique({ where: { code: roleCode } });
    if (!role) {
      console.log(`SKIP ${roleCode}: role row missing — run prisma/seed.ts or create the role first`);
      continue;
    }
    for (const code of Object.keys(permIds)) {
      const existing = await db.rolePermission.findUnique({
        where: { roleCode_permissionId: { roleCode, permissionId: permIds[code] } },
      });
      if (existing) {
        console.log(`already granted: ${roleCode} × ${code}`);
      } else {
        await db.rolePermission.create({ data: { roleCode, permissionId: permIds[code] } });
        console.log(`granted: ${roleCode} × ${code}`);
      }
    }
  }

  console.log(
    "Advertising RBAC patch complete. Staff must sign out/in (or restart the dev server) so sessions pick up the new permissions."
  );
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => db.$disconnect());
