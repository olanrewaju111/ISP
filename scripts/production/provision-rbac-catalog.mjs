#!/usr/bin/env bun
/**
 * Safe RBAC catalogue provisioner.
 *
 * Default mode is read-only. Pass --apply to create missing Role/Permission
 * catalogue rows. Baseline RolePermission grants are created ONLY when the
 * database is demonstrably pristine: exactly the SUPER_ADMIN role exists and
 * both Permission and RolePermission are empty. On an initialized database,
 * this tool never repairs, restores, or changes grants.
 *
 * This is not the demo seed and never creates users, passwords, or demo data.
 */
import { PrismaClient } from "../../src/lib/prisma-client.ts";
import { ROLE_PERMISSION_MAP, permissionCodesForSeed } from "../../src/lib/rbac.ts";

const APPLY = process.argv.includes("--apply");
const prisma = new PrismaClient();

const ROLES = [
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
];

const PERMISSIONS = [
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
  ["finance.refund", "FINANCE", "approve", "Approve and reconcile refunds"],
  ["finance.confirm", "FINANCE", "write", "Confirm provider payments"],
  ["finance.invoice", "FINANCE", "write", "Manage invoices"],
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
  ["hotspot.service_bind", "NETWORK", "approve", "Bind eligible hotspot services to verified network identities"],
  ["fup.write", "NETWORK", "write", "Manage fair usage policy enforcement"],
  ["reports.view", "REPORTS", "read", "Run reports"],
  ["audit.view", "SYSTEM", "read", "View audit trail"],
  ["settings.write", "SYSTEM", "admin", "Platform settings"],
  ["agent.portal", "AGENTS", "read", "Agent portal access"],
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function summarize(snapshot) {
  const roleCodes = snapshot.roles.map((row) => row.code).sort();
  const permissionCodes = snapshot.permissions.map((row) => row.code).sort();
  const knownRoles = new Set(ROLES.map(([code]) => code));
  const knownPermissions = new Set(PERMISSIONS.map(([code]) => code));
  return {
    roleCount: snapshot.roles.length,
    permissionCount: snapshot.permissions.length,
    grantCount: snapshot.grants,
    missingRoles: [...knownRoles].filter((code) => !roleCodes.includes(code)).sort(),
    missingPermissions: [...knownPermissions].filter((code) => !permissionCodes.includes(code)).sort(),
    unexpectedRoles: roleCodes.filter((code) => !knownRoles.has(code)),
    unexpectedPermissions: permissionCodes.filter((code) => !knownPermissions.has(code)),
  };
}

async function inspect(tx = prisma) {
  const [roles, permissions, grants] = await Promise.all([
    tx.role.findMany({ select: { code: true } }),
    tx.permission.findMany({ select: { code: true } }),
    tx.rolePermission.count(),
  ]);
  return { roles, permissions, grants };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL ?? "";
  assert(/^postgres(?:ql)?:\/\//i.test(databaseUrl), "DATABASE_URL must point to PostgreSQL; refusing SQLite or an unknown provider.");

  const before = await inspect();
  const summary = summarize(before);
  const pristine = before.roles.length === 1 &&
    before.roles[0]?.code === "SUPER_ADMIN" &&
    before.permissions.length === 0 &&
    before.grants === 0;

  console.log("RBAC catalogue preflight");
  console.log(JSON.stringify({ mode: APPLY ? "APPLY" : "READ_ONLY", pristine, ...summary }, null, 2));

  if (!APPLY) {
    console.log("Read-only mode: no database changes made. Re-run with --apply to provision missing catalogue rows.");
    return;
  }

  const initialGrantProvisioning = pristine;
  const result = await prisma.$transaction(async (tx) => {
    // Recheck inside the serializable transaction. Do not rely on the earlier
    // preflight snapshot if another operator changed the catalogue meanwhile.
    const current = await inspect(tx);
    const stillPristine = current.roles.length === 1 &&
      current.roles[0]?.code === "SUPER_ADMIN" &&
      current.permissions.length === 0 &&
      current.grants === 0;
    if (initialGrantProvisioning && !stillPristine) {
      throw new Error("RBAC state changed after preflight; refusing initial grant provisioning. Re-run the read-only check.");
    }

    for (const [code, name, description] of ROLES) {
      await tx.role.upsert({
        where: { code },
        create: { code, name, description },
        update: {},
      });
    }

    for (const [code, module, action, description] of PERMISSIONS) {
      await tx.permission.upsert({
        where: { code },
        create: { code, module, action, description },
        update: {},
      });
    }

    let grantsCreated = 0;
    if (initialGrantProvisioning) {
      const catalog = await tx.permission.findMany({ select: { id: true, code: true } });
      const idByCode = new Map(catalog.map((item) => [item.code, item.id]));
      const grantRows = [];
      for (const roleCode of Object.keys(ROLE_PERMISSION_MAP)) {
        const codes = permissionCodesForSeed(roleCode, catalog.map((item) => item.code));
        for (const code of codes) {
          const permissionId = idByCode.get(code);
          assert(permissionId, `Canonical permission "${code}" was not persisted.`);
          grantRows.push({ roleCode, permissionId });
        }
      }
      const created = await tx.rolePermission.createMany({ data: grantRows });
      grantsCreated = created.count;
    }

    await tx.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorName: "production-rbac-provisioner",
        action: initialGrantProvisioning ? "RBAC_CATALOG_INITIAL_PROVISION" : "RBAC_CATALOG_ADDITIVE_PROVISION",
        entityType: "Role",
        entityId: "RBAC_CATALOG",
        afterJson: JSON.stringify({
          roles: ROLES.length,
          permissions: PERMISSIONS.length,
          grantsCreated,
          initialGrantProvisioning,
        }),
        source: "production_rbac_provisioner",
      },
    });

    return { grantsCreated, initialGrantProvisioning };
  }, { isolationLevel: "Serializable" });

  const after = summarize(await inspect());
  console.log(JSON.stringify({ applied: true, ...result, after }, null, 2));
  if (!result.initialGrantProvisioning && after.grantCount === 0) {
    console.warn("WARNING: catalogue rows were added, but no grants were changed. This is intentional. Review and assign permissions through Super Admin; do not use this tool to restore grants.");
  }
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ event: "rbac.catalog_provision_failed", errorName: error instanceof Error ? error.name : "UnknownError" }));
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
