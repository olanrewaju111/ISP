/**
 * PostgreSQL concurrency proof for staff and customer session caps.
 *
 * Uses real concurrent Prisma transactions against PostgreSQL. Do not run
 * against SQLite: its locking model cannot prove cross-worker row serialization.
 */
import { randomUUID } from "node:crypto";
import { db } from "../../src/lib/db";
import { createSession, getSessionUser, hashPassword } from "../../src/lib/auth";
import { customerFromToken, hashCustomerPassword, loginCustomer, resetPassword, verifyCustomerPassword } from "../../src/lib/customer-auth";
import { codeDigestHmac, storedCodeValueHmac, OTP_TTL_MINUTES } from "../../src/lib/otp";
import { hashSessionToken } from "../../src/lib/session-token";
import { assertAnotherActiveSuperAdmin } from "../../src/lib/staff-admin-policy";
import { CUSTOMER_SESSION_CAP, STAFF_SESSION_CAP } from "../../src/lib/session-policy";

if (process.env.NODE_ENV === "production") {
  throw new Error("Authentication concurrency verification must never run in production");
}
if (!process.env.DATABASE_URL?.startsWith("postgres")) {
  throw new Error("Authentication concurrency verification requires PostgreSQL");
}

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const staffEmail = `ci-session-staff-${suffix}@example.invalid`;
const customerEmail = `ci-session-customer-${suffix}@example.invalid`;
let staffId: string | null = null;
let agentId: string | null = null;
let agentUserId: string | null = null;
let portalUserId: string | null = null;
let accountId: string | null = null;
let customerId: string | null = null;
const lastAdminFixtureIds: string[] = [];

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
  console.log(`PASS  ${message}`);
}

async function runConcurrent<T>(label: string, count: number, fn: (index: number) => Promise<T>): Promise<T[]> {
  const results = await Promise.allSettled(Array.from({ length: count }, (_, index) => fn(index)));
  const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (rejected.length) {
    throw new Error(`${label}: ${rejected.length}/${count} transactions failed: ${rejected.map((item) => String(item.reason)).join(" | ")}`);
  }
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
}

try {
  await db.role.upsert({
    where: { code: "SUPER_ADMIN" },
    create: { code: "SUPER_ADMIN", name: "CI Session Test Admin", description: "Ephemeral CI fixture" },
    update: {},
  });
  // Two concurrent administrators must not be able to remove one another
  // and leave the platform with zero active SUPER_ADMIN accounts.
  const lastAdminPasswordHash = await hashPassword("CI-only-last-admin-password-NotForProduction-2026");
  const lastAdminFixtures = await Promise.all([0, 1].map((index) =>
    db.user.create({
      data: {
        email: `ci-last-admin-${index}-${suffix}@example.invalid`,
        name: `CI Last Admin ${index}`,
        passwordHash: lastAdminPasswordHash,
        roleCode: "SUPER_ADMIN",
        status: "ACTIVE",
      },
    }),
  ));
  lastAdminFixtureIds.push(...lastAdminFixtures.map((item) => item.id));
  const lastAdminRaces = await Promise.allSettled(lastAdminFixtures.map((target) =>
    db.$transaction(async (tx) => {
      const current = await tx.user.findUnique({
        where: { id: target.id },
        select: { id: true, roleCode: true, status: true },
      });
      if (!current) throw new Error("Last-admin fixture disappeared");
      await assertAnotherActiveSuperAdmin(tx, current.id);
      await tx.user.update({ where: { id: current.id }, data: { status: "SUSPENDED" } });
    }, { isolationLevel: "Serializable" }),
  ));
  const remainingActiveSuperAdmins = await db.user.count({
    where: { id: { in: lastAdminFixtureIds }, roleCode: "SUPER_ADMIN", status: "ACTIVE" },
  });
  assert(
    remainingActiveSuperAdmins >= 1 && lastAdminRaces.some((result) => result.status === "rejected"),
    `concurrent last-admin suspension preserves an active SUPER_ADMIN (remaining=${remainingActiveSuperAdmins}, outcomes=${lastAdminRaces.map((result) => result.status).join(",")})`,
  );

  await db.role.upsert({
    where: { code: "AGENT" },
    create: { code: "AGENT", name: "CI Session Test Agent", description: "Ephemeral CI fixture" },
    update: {},
  });
  const agency = await db.agent.create({
    data: {
      code: `AG-CI-${suffix}`,
      businessName: "CI Session Test Agency",
      contactName: "CI Operator",
      phone: "+2348000000000",
      region: "CI",
      status: "ACTIVE",
    },
  });
  agentId = agency.id;
  const agentPasswordHash = await hashPassword("CI-only-agent-password-NotForProduction-2026");
  const agentUser = await db.user.create({
    data: {
      email: `ci-agent-session-${suffix}@example.invalid`,
      name: "CI Session Test Agent User",
      passwordHash: agentPasswordHash,
      roleCode: "AGENT",
      agentId: agency.id,
      status: "ACTIVE",
    },
  });
  agentUserId = agentUser.id;
  const agentLoginRace = await Promise.allSettled([
    createSession(agentUser.id, "postgres-ci-agent-suspension-race", agentPasswordHash, "AGENT", agency.id),
    db.$transaction(async (tx) => {
      await tx.agent.update({ where: { id: agency.id }, data: { status: "SUSPENDED" } });
      await tx.userSession.updateMany({
        where: { userId: agentUser.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }),
  ]);
  // Reactivation must not resurrect a session that raced with suspension.
  await db.agent.update({ where: { id: agency.id }, data: { status: "ACTIVE" } });
  const agentSession = agentLoginRace[0].status === "fulfilled" ? agentLoginRace[0].value : null;
  const agentSessionRow = agentSession
    ? await db.userSession.findUnique({ where: { token: hashSessionToken(agentSession.token) } })
    : null;
  assert(
    agentLoginRace[1].status === "fulfilled" &&
      ((!agentSession && agentLoginRace[0].status === "rejected") ||
        (!!agentSessionRow && agentSessionRow.revokedAt !== null && await getSessionUser(agentSession!.token) === null)),
    `agency suspension cannot leave a reusable agent session after reactivation (login=${agentLoginRace[0].status})`,
  );

  const initialStaffPasswordHash = await hashPassword("CI-only-staff-password-NotForProduction-2026");
  const staff = await db.user.create({
    data: {
      email: staffEmail,
      name: "CI Session Test Staff",
      passwordHash: initialStaffPasswordHash,
      roleCode: "SUPER_ADMIN",
      status: "ACTIVE",
    },
  });
  staffId = staff.id;

  const staffLogins = await runConcurrent("staff logins", 24, (index) =>
    createSession(staff.id, "postgres-ci-staff-" + index, initialStaffPasswordHash, "SUPER_ADMIN", null),
  );
  const activeStaff = await db.userSession.count({
    where: { userId: staff.id, revokedAt: null, expiresAt: { gt: new Date() } },
  });
  assert(
    staffLogins.length === 24 && activeStaff === STAFF_SESSION_CAP,
    `24 concurrent staff logins complete; active sessions=${activeStaff}, cap=${STAFF_SESSION_CAP}`,
  );
  const staffRows = await db.userSession.findMany({ where: { userId: staff.id } });
  assert(
    staffRows.length === 24 && staffRows.filter((row) => row.revokedAt !== null).length === 24 - STAFF_SESSION_CAP,
    "staff login race revokes every excess session and leaves no hidden active overflow",
  );

  // A password reset must revoke all sessions in the same transaction as the
  // password change. A later login holding the old verified hash must fail.
  const resetStaffPasswordHash = await hashPassword("CI-only-reset-staff-password-NotForProduction-2026");
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: staff.id }, data: { passwordHash: resetStaffPasswordHash } });
    await tx.userSession.updateMany({
      where: { userId: staff.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });
  const activeAfterStaffReset = await db.userSession.count({
    where: { userId: staff.id, revokedAt: null, expiresAt: { gt: new Date() } },
  });
  assert(activeAfterStaffReset === 0, "staff password reset transaction revokes all previously active sessions");
  let staleStaffLoginRejected = false;
  try {
    await createSession(staff.id, "postgres-ci-stale-password", initialStaffPasswordHash, "SUPER_ADMIN", null);
  } catch {
    staleStaffLoginRejected = true;
  }
  assert(staleStaffLoginRejected, "staff login cannot mint a session with a password hash invalidated by reset");

  let staleStaffRoleRejected = false;
  try {
    await createSession(staff.id, "postgres-ci-stale-role", resetStaffPasswordHash, "AGENT", null);
  } catch {
    staleStaffRoleRejected = true;
  }
  assert(staleStaffRoleRejected, "staff login cannot mint a session with a role snapshot invalidated by an administrative change");

  const customer = await db.customer.create({
    data: {
      code: `HFX-C-CI-${suffix}`,
      name: "CI Session Test Customer",
      type: "RESIDENTIAL",
      email: customerEmail,
    },
  });
  customerId = customer.id;
  const account = await db.customerAccount.create({
    data: { accountNumber: `HFX-A-CI-${suffix}`, customerId: customer.id },
  });
  accountId = account.id;
  const portalUser = await db.customerPortalUser.create({
    data: {
      email: customerEmail,
      passwordHash: await hashCustomerPassword("CI-only-password-NotForProduction-2026"),
      customerAccountId: account.id,
      status: "ACTIVE",
    },
  });
  portalUserId = portalUser.id;

  const customerLogins = await runConcurrent("customer logins", 24, (index) =>
    loginCustomer(customerEmail, "CI-only-password-NotForProduction-2026", `postgres-ci-customer-${index}`),
  );
  const activeCustomer = await db.customerSession.count({
    where: { portalUserId: portalUser.id, revokedAt: null, expiresAt: { gt: new Date() } },
  });
  assert(
    customerLogins.length === 24 && activeCustomer === CUSTOMER_SESSION_CAP,
    `24 concurrent customer logins complete; active sessions=${activeCustomer}, cap=${CUSTOMER_SESSION_CAP}`,
  );
  const customerRows = await db.customerSession.findMany({ where: { portalUserId: portalUser.id } });
  assert(
    customerRows.length === 24 && customerRows.filter((row) => row.revokedAt !== null).length === 24 - CUSTOMER_SESSION_CAP,
    "customer login race revokes every excess session and leaves no hidden active overflow",
  );

  // Exercise the actual customer reset implementation against PostgreSQL
  // while a login is attempting to use the old password hash.
  const oldCustomerPassword = "CI-only-password-NotForProduction-2026";
  const newCustomerPassword = "CI-only-reset-password-NotForProduction-2026";
  const resetCode = "482915";
  const otpPepper = process.env.HFX_PORTAL_OTP_PEPPER || "ci-only-not-a-production-secret-portal-otp-pepper-2026";
  process.env.HFX_PORTAL_OTP_PEPPER = otpPepper;
  const resetKey = `portal_verify:reset:${customerEmail}`;
  await db.systemSetting.upsert({
    where: { key: resetKey },
    create: {
      key: resetKey,
      value: storedCodeValueHmac(codeDigestHmac(resetCode, otpPepper), Date.now() + OTP_TTL_MINUTES * 60_000),
      category: "PORTAL",
    },
    update: {
      value: storedCodeValueHmac(codeDigestHmac(resetCode, otpPepper), Date.now() + OTP_TTL_MINUTES * 60_000),
    },
  });
  const customerResetRace = await Promise.allSettled([
    loginCustomer(customerEmail, oldCustomerPassword, "postgres-ci-reset-race"),
    resetPassword(customerEmail, resetCode, newCustomerPassword),
  ]);
  const afterCustomerReset = await db.customerPortalUser.findUnique({ where: { id: portalUser.id } });
  const liveCustomerSessionsAfterReset = await db.customerSession.count({
    where: { portalUserId: portalUser.id, revokedAt: null, expiresAt: { gt: new Date() } },
  });
  const racedCustomerLogin = customerResetRace[0].status === "fulfilled" ? customerResetRace[0].value : null;
  const racedCustomerContext = racedCustomerLogin ? await customerFromToken(racedCustomerLogin.token) : null;
  assert(
    !!afterCustomerReset &&
      await verifyCustomerPassword(newCustomerPassword, afterCustomerReset.passwordHash) &&
      !await verifyCustomerPassword(oldCustomerPassword, afterCustomerReset.passwordHash) &&
      liveCustomerSessionsAfterReset === 0 &&
      !racedCustomerContext,
    `customer password reset wins PostgreSQL login race; all sessions dead (outcomes=${customerResetRace.map((result) => result.status).join(",")})`,
  );
  // Customer suspension must revoke all portal sessions atomically. The
  // same account/customer row locks are used by loginCustomer and the customer
  // administration route, preventing a session from slipping past the sweep.
  const customerSuspensionRace = await Promise.allSettled([
    loginCustomer(customerEmail, newCustomerPassword, "postgres-ci-customer-suspension-race"),
    db.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`SELECT ca."id" FROM "CustomerAccount" ca JOIN "Customer" c ON c."id" = ca."customerId" WHERE ca."id" = ${account.id} FOR UPDATE OF ca, c`;
      await tx.customer.update({ where: { id: customer.id }, data: { status: "SUSPENDED" } });
      await tx.customerAccount.update({ where: { id: account.id }, data: { status: "SUSPENDED" } });
      await tx.customerSession.updateMany({
        where: { revokedAt: null, portalUser: { customerAccountId: account.id } },
        data: { revokedAt: new Date() },
      });
    }),
  ]);
  const racedSuspensionLogin = customerSuspensionRace[0].status === "fulfilled"
    ? customerSuspensionRace[0].value
    : null;
  // Reactivation must not restore credentials that were live before suspension.
  await db.$transaction(async (tx) => {
    await tx.customer.update({ where: { id: customer.id }, data: { status: "ACTIVE" } });
    await tx.customerAccount.update({ where: { id: account.id }, data: { status: "ACTIVE" } });
  });
  const activeAfterCustomerReactivation = await db.customerSession.count({
    where: { portalUserId: portalUser.id, revokedAt: null, expiresAt: { gt: new Date() } },
  });
  const suspensionLoginContext = racedSuspensionLogin
    ? await customerFromToken(racedSuspensionLogin.token)
    : null;
  assert(
    customerSuspensionRace[1].status === "fulfilled" &&
      activeAfterCustomerReactivation === 0 &&
      !suspensionLoginContext,
    `customer suspension cannot leave reusable sessions after reactivation (login=${customerSuspensionRace[0].status})`,
  );

  let oldCustomerPasswordRejected = false;
  try {
    await loginCustomer(customerEmail, oldCustomerPassword, "postgres-ci-stale-customer-password");
  } catch {
    oldCustomerPasswordRejected = true;
  }
  assert(oldCustomerPasswordRejected, "customer cannot authenticate with password hash invalidated by reset");

  // Expiry and revocation are enforced by the real token resolvers for
  // both identity planes, not only by list-query filters.
  const expiredStaffToken = randomUUID().replace(/-/g, "");
  await db.userSession.create({
    data: {
      token: hashSessionToken(expiredStaffToken),
      userId: staff.id,
      expiresAt: new Date(Date.now() - 1_000),
    },
  });
  assert(await getSessionUser(expiredStaffToken) === null, "staff authentication rejects an expired database session");
  const revokedStaffToken = randomUUID().replace(/-/g, "");
  await db.userSession.create({
    data: {
      token: hashSessionToken(revokedStaffToken),
      userId: staff.id,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: new Date(),
    },
  });
  assert(await getSessionUser(revokedStaffToken) === null, "staff authentication rejects a revoked but unexpired database session");

  const expiredCustomerToken = randomUUID().replace(/-/g, "");
  await db.customerSession.create({
    data: {
      token: hashSessionToken(expiredCustomerToken),
      portalUserId: portalUser.id,
      expiresAt: new Date(Date.now() - 1_000),
    },
  });
  assert(await customerFromToken(expiredCustomerToken) === null, "customer authentication rejects an expired database session");
  const revokedCustomerToken = randomUUID().replace(/-/g, "");
  await db.customerSession.create({
    data: {
      token: hashSessionToken(revokedCustomerToken),
      portalUserId: portalUser.id,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: new Date(),
    },
  });
  assert(await customerFromToken(revokedCustomerToken) === null, "customer authentication rejects a revoked but unexpired database session");

  // Verify tokens are stored only as digests, not as usable plaintext.
  const sampleStaff = staffLogins[0];
  const sampleCustomer = customerLogins[0];
  assert(
    staffRows.every((row) => row.token !== sampleStaff.token) &&
      customerRows.every((row) => row.token !== sampleCustomer.token) &&
      staffRows.some((row) => row.token === hashSessionToken(sampleStaff.token)) &&
      customerRows.some((row) => row.token === hashSessionToken(sampleCustomer.token)),
    "staff and customer session credentials are persisted as token digests",
  );

  console.log("Authentication session concurrency verification completed.");
} catch (error) {
  console.error("FAIL  Authentication session concurrency verification", error);
  process.exitCode = 1;
} finally {
  try {
    if (portalUserId) {
      await db.systemSetting.deleteMany({ where: { key: `portal_verify:reset:${customerEmail}` } });
      await db.customerSession.deleteMany({ where: { portalUserId } });
      await db.customerPortalUser.delete({ where: { id: portalUserId } });
    }
    if (accountId) await db.customerAccount.delete({ where: { id: accountId } });
    if (customerId) await db.customer.delete({ where: { id: customerId } });
    if (staffId) {
      await db.userSession.deleteMany({ where: { userId: staffId } });
      await db.user.delete({ where: { id: staffId } });
    }
    if (agentUserId) {
      await db.userSession.deleteMany({ where: { userId: agentUserId } });
      await db.user.delete({ where: { id: agentUserId } });
    }
    if (agentId) await db.agent.delete({ where: { id: agentId } });
    if (lastAdminFixtureIds.length) {
      await db.userSession.deleteMany({ where: { userId: { in: lastAdminFixtureIds } } });
      await db.user.deleteMany({ where: { id: { in: lastAdminFixtureIds } } });
    }
  } catch (cleanupError) {
    console.error("FAIL  Authentication session fixture cleanup", cleanupError);
    process.exitCode = 1;
  }
  await db.$disconnect();
}
