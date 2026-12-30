#!/usr/bin/env bun
/**
 * PostgreSQL integration journey for the actual Super Admin RBAC and staff
 * route handlers. This is CI-only and must never target production.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { db } from "../../src/lib/db";
import { createSession, hashPassword, SESSION_COOKIE } from "../../src/lib/auth";
import { permissionCodesForRole, hasRolePermission } from "../../src/lib/role-authorization";
import { GET as getRolePermissions, PUT as putRolePermissions } from "../../src/app/api/role-permissions/route";
import { POST as createStaff, PATCH as updateStaff, DELETE as deleteStaff } from "../../src/app/api/staff/route";
import { GET as getStaffSessions, POST as revokeStaffSession } from "../../src/app/api/staff/sessions/route";

// This test mutates roles, permissions, grants, users, sessions and audit rows.
// Fail closed unless it is explicitly opted in to a loopback-only disposable DB.
if (process.env.NODE_ENV === "production") {
  throw new Error("RBAC route integration tests must never run in production");
}
if (process.env.RBAC_INTEGRATION_TEST_ALLOW_MUTATIONS !== "true") {
  throw new Error("Set RBAC_INTEGRATION_TEST_ALLOW_MUTATIONS=true only for the dedicated disposable RBAC test database");
}
const integrationDatabaseUrl = process.env.DATABASE_URL;
if (!integrationDatabaseUrl) throw new Error("DATABASE_URL is required");
let integrationDatabase: URL;
try {
  integrationDatabase = new URL(integrationDatabaseUrl);
} catch {
  throw new Error("DATABASE_URL must be a valid PostgreSQL URL");
}
const integrationDatabaseName = decodeURIComponent(integrationDatabase.pathname.replace(/^\\/+/, ""));
if (!["postgres:", "postgresql:"].includes(integrationDatabase.protocol)) {
  throw new Error("RBAC route integration tests require PostgreSQL");
}
if (!["localhost", "127.0.0.1", "::1"].includes(integrationDatabase.hostname)) {
  throw new Error("RBAC route integration tests may connect only to loopback PostgreSQL");
}
if (integrationDatabaseName !== "isp_rbac_routes") {
  throw new Error("RBAC route integration tests may use only the dedicated isp_rbac_routes database");
}

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const fixturePassword = "CI-only-RBAC-password-NotForProduction-2026";
const fixtureRoles = ["SUPER_ADMIN", "SUPPORT_AGENT", "AGENT", "AUDITOR"] as const;
const fixturePermissions = [
  { code: "support.read", module: "SUPPORT", action: "read", description: "CI support read" },
  { code: "support.write", module: "SUPPORT", action: "write", description: "CI support write" },
  { code: "agent.portal", module: "AGENTS", action: "read", description: "CI agent portal" },
];
const fixtureUserIds: string[] = [];
const createdRoleCodes: string[] = [];
const createdPermissionCodes: string[] = [];
const originalPermissions = new Map<string, { module: string; action: string; description: string | null }>();
let originalGrants: Array<{ roleCode: string; permissionId: string }> = [];
let grantsMutated = false;
let actorToken = "";
let actorId = "";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
  console.log("PASS  " + message);
}

async function responseData(response: Response): Promise<any> {
  const body = await response.json();
  return { status: response.status, body };
}

function request(method: string, path: string, token: string, body?: unknown): NextRequest {
  const headers = new Headers({
    cookie: `${SESSION_COOKIE}=${token}`,
    origin: "https://ci-rbac.example.invalid",
    host: "ci-rbac.example.invalid",
    "x-forwarded-host": "ci-rbac.example.invalid",
    "x-forwarded-proto": "https",
    "sec-fetch-site": "same-origin",
  });
  if (body !== undefined) headers.set("content-type", "application/json");
  return new NextRequest(`https://ci-rbac.example.invalid${path}`, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createFixtureUser(roleCode: string, label: string): Promise<{ id: string; token: string }> {
  const email = `ci-rbac-${label}-${suffix}@example.invalid`;
  const passwordHash = await hashPassword(fixturePassword);
  const user = await db.user.create({
    data: { email, name: `CI RBAC ${label}`, passwordHash, roleCode, status: "ACTIVE" },
  });
  fixtureUserIds.push(user.id);
  const session = await createSession(user.id, "ci-rbac-integration", passwordHash, roleCode, null);
  return { id: user.id, token: session.token };
}

try {
  for (const code of fixtureRoles) {
    const existing = await db.role.findUnique({ where: { code } });
    if (!existing) createdRoleCodes.push(code);
    await db.role.upsert({
      where: { code },
      create: { code, name: `CI ${code}`, description: "Ephemeral RBAC integration fixture" },
      update: {},
    });
  }

  for (const permission of fixturePermissions) {
    const existing = await db.permission.findUnique({ where: { code: permission.code } });
    if (existing) {
      originalPermissions.set(permission.code, {
        module: existing.module, action: existing.action, description: existing.description,
      });
    } else {
      createdPermissionCodes.push(permission.code);
    }
    await db.permission.upsert({
      where: { code: permission.code },
      create: permission,
      update: { module: permission.module, action: permission.action, description: permission.description },
    });
  }

  originalGrants = await db.rolePermission.findMany({
    where: { roleCode: { in: ["SUPPORT_AGENT", "AGENT", "AUDITOR"] } },
    select: { roleCode: true, permissionId: true },
  });
  grantsMutated = true;

  // Seed intentionally adversarial/stale rows: runtime and GET filtering must
  // not expose AGENT anything but agent.portal or AUDITOR anything but reads.
  for (const roleCode of ["SUPPORT_AGENT", "AGENT", "AUDITOR"]) {
    await db.rolePermission.deleteMany({ where: { roleCode } });
  }
  const permissionRows = await db.permission.findMany({
    where: { code: { in: fixturePermissions.map((p) => p.code) } },
    select: { id: true, code: true },
  });
  const permissionId = new Map(permissionRows.map((p) => [p.code, p.id]));
  for (const code of ["support.read", "support.write", "agent.portal"]) {
    await db.rolePermission.create({ data: { roleCode: "AUDITOR", permissionId: permissionId.get(code)! } });
  }
  for (const code of ["support.read", "agent.portal"]) {
    await db.rolePermission.create({ data: { roleCode: "AGENT", permissionId: permissionId.get(code)! } });
  }

  const actor = await createFixtureUser("SUPER_ADMIN", "actor");
  actorId = actor.id;
  actorToken = actor.token;

  const nonAdmin = await createFixtureUser("SUPPORT_AGENT", "non-admin");
  const deniedRoleView = await responseData(await getRolePermissions(request("GET", "/api/role-permissions", nonAdmin.token)));
  assert(deniedRoleView.status === 403, "non-Super-Admin cannot read role administration data");
  const deniedStaffCreate = await responseData(await createStaff(request("POST", "/api/staff", nonAdmin.token, {
    name: "Should Not Exist", email: `ci-rbac-denied-${suffix}@example.invalid`,
    roleCode: "SUPPORT_AGENT", password: fixturePassword,
  })));
  assert(deniedStaffCreate.status === 403, "non-Super-Admin cannot create staff identities");

  const roleView = await responseData(await getRolePermissions(request("GET", "/api/role-permissions", actorToken)));
  assert(roleView.status === 200, "Super Admin can read the role/permission catalog");
  const roleRows = roleView.body.data.roles as Array<{ code: string; permissionCodes: string[] }>;
  assert(roleRows.find((r) => r.code === "AGENT")?.permissionCodes.join(",") === "agent.portal",
    "AGENT catalog view filters stale grants to agent.portal only");
  assert(roleRows.find((r) => r.code === "AUDITOR")?.permissionCodes.join(",") === "support.read",
    "AUDITOR catalog view filters write and agency-portal grants");

  const auditorWrite = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "AUDITOR", permissionCodes: ["support.write"] }),
  ));
  assert(auditorWrite.status === 400, "role API rejects write permissions for AUDITOR");
  const auditorPortal = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "AUDITOR", permissionCodes: ["agent.portal"] }),
  ));
  assert(auditorPortal.status === 400, "role API rejects agent.portal for AUDITOR");
  const agentExpanded = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "AGENT", permissionCodes: ["support.read"] }),
  ));
  assert(agentExpanded.status === 400, "role API rejects broadening AGENT beyond agent.portal");
  const agentEmpty = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "AGENT", permissionCodes: [] }),
  ));
  assert(agentEmpty.status === 400, "role API rejects removing AGENT's required portal permission");
  const superAdminEdit = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "SUPER_ADMIN", permissionCodes: [] }),
  ));
  assert(superAdminEdit.status === 403, "role API protects immutable SUPER_ADMIN grants");
  const unknownPermission = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "SUPPORT_AGENT", permissionCodes: ["ci.unknown.permission"] }),
  ));
  assert(unknownPermission.status === 400, "role API rejects permission codes absent from the catalog");

  const affected = await createFixtureUser("SUPPORT_AGENT", "grant-target");
  const grant = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "SUPPORT_AGENT", permissionCodes: ["support.read"] }),
  ));
  assert(grant.status === 200 && await hasRolePermission("SUPPORT_AGENT", "support.read"),
    "persisted grant takes effect immediately through the runtime authorization resolver");
  const affectedSession = await db.userSession.findUnique({ where: { token: (await import("../../src/lib/session-token")).hashSessionToken(affected.token) } });
  assert(!!affectedSession?.revokedAt && grant.body.data.sessionsRevokedForUsers >= 1,
    "grant replacement revokes active sessions for users assigned to the changed role");
  const revoke = await responseData(await putRolePermissions(
    request("PUT", "/api/role-permissions", actorToken, { roleCode: "SUPPORT_AGENT", permissionCodes: [] }),
  ));
  assert(revoke.status === 200 && !await hasRolePermission("SUPPORT_AGENT", "support.read"),
    "revoked permission stops authorizing the next request without a stale cache");
  assert((await permissionCodesForRole("AGENT")).every((code) => code === "agent.portal"),
    "runtime AGENT resolver strips all non-portal grants");
  assert((await permissionCodesForRole("AUDITOR")).every((code) => code === "support.read"),
    "runtime AUDITOR resolver strips write and agent-portal grants");
  assert(await hasRolePermission("SUPER_ADMIN", "ci.nonexistent.permission"),
    "SUPER_ADMIN break-glass authorization is independent of catalog contents");

  const created = await responseData(await createStaff(request("POST", "/api/staff", actorToken, {
    name: "CI Created Staff", email: `ci-rbac-created-${suffix}@example.invalid`,
    roleCode: "SUPPORT_AGENT", password: fixturePassword,
  })));
  assert(created.status === 201, "staff POST creates a role-assigned identity through the actual route");
  const createdId = created.body.data.id as string;
  fixtureUserIds.push(createdId);
  const createAudit = await db.auditLog.findFirst({ where: { actorId, action: "STAFF_CREATE", entityId: createdId } });
  assert(!!createAudit, "staff creation writes its audit record");

  const createdUser = await db.user.findUniqueOrThrow({ where: { id: createdId } });
  const createdSession = await createSession(createdId, "ci-rbac-staff-session", createdUser.passwordHash, createdUser.roleCode, null);
  const suspended = await responseData(await updateStaff(request("PATCH", "/api/staff", actorToken, {
    userId: createdId, status: "SUSPENDED",
  })));
  assert(suspended.status === 200, "staff PATCH suspends an identity through the actual route");
  const suspendedSession = await db.userSession.findUnique({
    where: { token: (await import("../../src/lib/session-token")).hashSessionToken(createdSession.token) },
  });
  assert(!!suspendedSession?.revokedAt, "staff suspension revokes its active sessions");
  assert(!!await db.auditLog.findFirst({ where: { actorId, action: "STAFF_SUSPEND", entityId: createdId } }),
    "staff suspension writes its audit record");

  const deletable = await createFixtureUser("SUPPORT_AGENT", "deletable");
  const softDelete = await responseData(await deleteStaff(request("DELETE", `/api/staff?id=${deletable.id}`, actorToken)));
  assert(softDelete.status === 200, "staff DELETE performs soft deactivation through the actual route");
  const deactivated = await db.user.findUnique({ where: { id: deletable.id } });
  assert(deactivated?.status === "DEACTIVATED", "staff DELETE preserves the identity as DEACTIVATED");
  assert(!!await db.auditLog.findFirst({ where: { actorId, action: "STAFF_DEACTIVATE", entityId: deletable.id } }),
    "staff deactivation writes its audit record");

  const sessionTarget = await createFixtureUser("SUPPORT_AGENT", "session-target");
  const sessionRow = await db.userSession.findFirst({
    where: { userId: sessionTarget.id, revokedAt: null },
  });
  assert(!!sessionRow, "session-revocation fixture has an active session");
  const sessionList = await responseData(await getStaffSessions(request("GET", "/api/staff/sessions", actorToken)));
  assert(sessionList.status === 200, "Super Admin can list active staff sessions");
  const revoked = await responseData(await revokeStaffSession(request("POST", "/api/staff/sessions", actorToken, {
    sessionId: sessionRow!.id,
  })));
  assert(revoked.status === 200 && !!await db.userSession.findFirst({ where: { id: sessionRow!.id, revokedAt: { not: null } } }),
    "session admin route revokes the selected session");
  assert(!!await db.auditLog.findFirst({ where: { actorId, action: "SESSION_REVOKE", entityId: sessionRow!.id } }),
    "session revocation writes its audit record");

  // Two real Super Admin sessions concurrently attempt to deactivate each
  // other. The actual HTTP handlers must never leave zero active admins.
  await db.user.update({ where: { id: actorId }, data: { status: "SUSPENDED" } });
  const adminA = await createFixtureUser("SUPER_ADMIN", "last-admin-a");
  const adminB = await createFixtureUser("SUPER_ADMIN", "last-admin-b");
  const otherActiveAdmins = await db.user.count({
    where: { roleCode: "SUPER_ADMIN", status: "ACTIVE", id: { notIn: [adminA.id, adminB.id] } },
  });
  const lastAdminResults = await Promise.all([
    deleteStaff(request("DELETE", `/api/staff?id=${adminB.id}`, adminA.token)),
    deleteStaff(request("DELETE", `/api/staff?id=${adminA.id}`, adminB.token)),
  ]);
  const lastAdminStatuses = await Promise.all(lastAdminResults.map((r) => r.status));
  const activeAdminsAfterRace = await db.user.count({ where: { roleCode: "SUPER_ADMIN", status: "ACTIVE" } });
  assert(activeAdminsAfterRace >= Math.max(1, otherActiveAdmins) &&
    (otherActiveAdmins > 0 || lastAdminStatuses.some((status) => status !== 200)),
    `concurrent actual staff DELETE handlers preserve an active Super Admin (statuses=${lastAdminStatuses.join(",")}, active=${activeAdminsAfterRace}, pre-existing-other-admins=${otherActiveAdmins})`);

  console.log("RBAC and staff route integration verification completed.");
} catch (error) {
  console.error("FAIL  RBAC and staff route integration verification", error);
  process.exitCode = 1;
} finally {
  try {
    if (fixtureUserIds.length) {
      await db.auditLog.deleteMany({ where: { actorId: { in: fixtureUserIds } } });
      await db.userSession.deleteMany({ where: { userId: { in: fixtureUserIds } } });
      await db.user.deleteMany({ where: { id: { in: fixtureUserIds } } });
    }
    if (actorId) {
      await db.auditLog.deleteMany({ where: { actorId } });
      await db.userSession.deleteMany({ where: { userId: actorId } });
      await db.user.deleteMany({ where: { id: actorId } });
    }
    if (grantsMutated) {
      await db.rolePermission.deleteMany({ where: { roleCode: { in: ["SUPPORT_AGENT", "AGENT", "AUDITOR"] } } });
      if (originalGrants.length) await db.rolePermission.createMany({ data: originalGrants, skipDuplicates: true });
    }
    for (const [code, original] of originalPermissions) {
      await db.permission.update({ where: { code }, data: original });
    }
    if (createdPermissionCodes.length) {
      const rows = await db.permission.findMany({ where: { code: { in: createdPermissionCodes } }, select: { id: true } });
      await db.rolePermission.deleteMany({ where: { permissionId: { in: rows.map((r) => r.id) } } });
      await db.permission.deleteMany({ where: { code: { in: createdPermissionCodes } } });
    }
    if (createdRoleCodes.length) await db.role.deleteMany({ where: { code: { in: createdRoleCodes } } });
  } catch (cleanupError) {
    console.error("FAIL  RBAC fixture cleanup", cleanupError);
    process.exitCode = 1;
  }
  await db.$disconnect();
}
