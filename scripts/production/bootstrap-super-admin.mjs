#!/usr/bin/env node
// One-time, operator-run production SUPER_ADMIN bootstrap.
// Run only through the dedicated Docker Compose bootstrap-admin profile.
import { createInterface } from "node:readline";
import { PrismaClient } from "../../src/lib/prisma-client.ts";
import { hashPassword } from "../../src/lib/password-hash.mjs";

const prisma = new PrismaClient();
let rl = createInterface({ input: process.stdin, output: process.stdout });

function ask(question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

function closePrompt() {
  rl?.close();
  rl = null;
}

function askHidden(label) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("A TTY is required so the password can be entered without echo.");
  }

  return new Promise((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdout.write("\n");
    };
    const onData = (chunk) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") {
          cleanup();
          reject(new Error("Bootstrap cancelled."));
          return;
        }
        if (char === "\r" || char === "\n") {
          cleanup();
          resolve(value);
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
        } else if (char >= " ") {
          value += char;
        }
      }
    };

    stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL ?? "";
  if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    throw new Error("DATABASE_URL must point to the production PostgreSQL database.");
  }

  console.log("Initial production administrator bootstrap");
  console.log("This creates one ACTIVE SUPER_ADMIN and writes a system audit event.\n");
  const name = (await ask("Administrator full name: ")).trim();
  const email = (await ask("Administrator email: ")).trim().toLowerCase();
  if (!name || name.length > 120) throw new Error("Name is required and must be at most 120 characters.");
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Enter a valid email address (maximum 254 characters).");
  }

  // Remove readline's terminal listener before raw-mode secret entry.
  closePrompt();
  const password = await askHidden("New password (minimum 16 characters; input hidden): ");
  const confirmation = await askHidden("Confirm password: ");
  if (password.length < 16) throw new Error("Password must be at least 16 characters.");
  if (password !== confirmation) throw new Error("Passwords do not match.");

  const passwordHash = await hashPassword(password);
  const created = await prisma.$transaction(async (tx) => {
    // The role row is the bootstrap mutex. FOR UPDATE serializes concurrent
    // attempts; selecting text avoids deserializing PostgreSQL's void lock result.
    await tx.role.upsert({
      where: { code: "SUPER_ADMIN" },
      create: {
        code: "SUPER_ADMIN",
        name: "Super Administrator",
        description: "Full platform access",
      },
      update: {},
    });
    await tx.$queryRaw`SELECT "code" FROM "Role" WHERE "code" = 'SUPER_ADMIN' FOR UPDATE`;

    const activeAdmin = await tx.user.findFirst({
      where: { roleCode: "SUPER_ADMIN", status: "ACTIVE" },
      select: { id: true },
    });
    if (activeAdmin) throw new Error("An ACTIVE SUPER_ADMIN already exists; refusing bootstrap.");

    const existingUser = await tx.user.findUnique({ where: { email }, select: { id: true } });
    if (existingUser) throw new Error("A user with that email already exists; refusing to alter it.");

    const user = await tx.user.create({
      data: { name, email, passwordHash, roleCode: "SUPER_ADMIN", status: "ACTIVE" },
      select: { id: true, email: true, roleCode: true },
    });

    await tx.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorName: "production-bootstrap",
        action: "SUPER_ADMIN_BOOTSTRAP",
        entityType: "User",
        entityId: user.id,
        afterJson: JSON.stringify({ email: user.email, roleCode: user.roleCode }),
        source: "production_bootstrap",
      },
    });
    return user;
  });

  console.log(`Created ${created.roleCode}: ${created.email}`);
  console.log("The password was not stored in plaintext or written to the audit log.");
  console.log("Sign in over HTTPS, then verify the account and retain the audit record.");
}

try {
  await main();
} catch (error) {
  console.error(`Bootstrap failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  closePrompt();
  await prisma.$disconnect();
}