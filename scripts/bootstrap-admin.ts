/**
 * Secure first-run administrator bootstrap.
 *
 * Creates ONLY the SUPER_ADMIN role and the first staff user. It deliberately
 * does not run the demo seed or create demo customers, vouchers, NAS devices,
 * financial records, or other sample data.
 *
 * Required environment:
 *   BOOTSTRAP_ADMIN_EMAIL
 *   BOOTSTRAP_ADMIN_NAME
 *   BOOTSTRAP_ADMIN_PASSWORD (minimum 14 characters)
 *   DATABASE_URL
 *
 * The command is one-time: it refuses to run if ANY staff User already exists.
 */
import { PrismaClient } from "../src/lib/prisma-client";
import { hashPassword } from "../src/lib/password-hash.mjs";

const db = new PrismaClient();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const email = required("BOOTSTRAP_ADMIN_EMAIL").toLowerCase();
  const name = required("BOOTSTRAP_ADMIN_NAME");
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD ?? "";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("BOOTSTRAP_ADMIN_EMAIL must be a valid email address");
  }
  if (name.length < 2 || name.length > 120) {
    throw new Error("BOOTSTRAP_ADMIN_NAME must be between 2 and 120 characters");
  }
  if (password.length < 14) {
    throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be at least 14 characters");
  }

  await db.$transaction(async (tx) => {
    const existingUsers = await tx.user.count();
    if (existingUsers !== 0) {
      throw new Error(
        `Bootstrap refused: ${existingUsers} staff user(s) already exist. Use the authenticated staff administration workflow instead.`,
      );
    }

    const existingEmail = await tx.user.findUnique({ where: { email } });
    if (existingEmail) throw new Error("Bootstrap refused: the email is already registered");

    await tx.role.upsert({
      where: { code: "SUPER_ADMIN" },
      create: {
        code: "SUPER_ADMIN",
        name: "Super Administrator",
        description: "Full platform access",
        isSystem: true,
      },
      update: {},
    });

    const user = await tx.user.create({
      data: {
        email,
        name,
        passwordHash: await hashPassword(password),
        roleCode: "SUPER_ADMIN",
        status: "ACTIVE",
      },
      select: { id: true, email: true, name: true, roleCode: true },
    });

    await tx.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorName: "first-run-bootstrap",
        action: "INITIAL_SUPER_ADMIN_BOOTSTRAP",
        entityType: "User",
        entityId: user.id,
        afterJson: JSON.stringify({ email: user.email, roleCode: user.roleCode }),
        source: "bootstrap",
      },
    });

    console.log("Initial SUPER_ADMIN created successfully.");
  }, { isolationLevel: "Serializable" });
}

main()
  .catch((error) => {
    console.error(JSON.stringify({ event: "bootstrap.failed", errorName: error instanceof Error ? error.name : "UNKNOWN" }));
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
