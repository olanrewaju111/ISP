/**
 * PostgreSQL concurrency proof for staff and customer session caps.
 *
 * Uses real concurrent Prisma transactions against PostgreSQL. Do not run
 * against SQLite: its locking model cannot prove cross-worker row serialization.
 */
import { randomUUID } from "node:crypto";
import { db } from "../../src/lib/db";
import { createSession, hashPassword } from "../../src/lib/auth";
import { hashCustomerPassword, loginCustomer } from "../../src/lib/customer-auth";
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
  const lastAdminFixtures = await Promise.all([0, 1].map((index) =>
    db.user.create({
      data: {
        email: `ci-last-admin-${index}-${suffix}@example.invalid`,
        name: `CI Last Admin ${index}`,
        passwordHash: hashPassword("CI-only-last-admin-password-NotForProduction-2026"),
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

  const initialStaffPasswordHash = hashPassword("CI-only-staff-password-NotForProduction-2026");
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
  const resetStaffPasswordHash = hashPassword("CI-only-reset-staff-password-NotForProduction-2026");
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
      passwordHash: hashCustomerPassword("CI-only-password-NotForProduction-2026"),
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
      await db.customerSession.deleteMany({ where: { portalUserId } });
      await db.customerPortalUser.delete({ where: { id: portalUserId } });
    }
    if (accountId) await db.customerAccount.delete({ where: { id: accountId } });
    if (customerId) await db.customer.delete({ where: { id: customerId } });
    if (staffId) {
      await db.userSession.deleteMany({ where: { userId: staffId } });
      await db.user.delete({ where: { id: staffId } });
    }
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
