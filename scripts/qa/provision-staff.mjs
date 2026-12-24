#!/usr/bin/env node
// Creates exactly three isolated QA identities per application role.
// Credentials are generated randomly and written to a mode-0600 file.
// This script refuses production URLs and non-QA database names.
import { randomBytes } from "node:crypto";
import { writeFile, chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../../src/lib/password-hash.mjs";

const databaseUrl = process.env.DATABASE_URL ?? "";
const parsed = (() => { try { return new URL(databaseUrl); } catch { return null; } })();
if (process.env.NODE_ENV === "production" && process.env.QA_PROVISION_ALLOW_PRODUCTION !== "true") {
  throw new Error("Refusing to run with NODE_ENV=production. Explicit QA override is not set.");
}
const databaseName = parsed?.pathname.replace(/^\\/+/, "");
if (!parsed || !/^postgres(?:ql)?:$/.test(parsed.protocol) || !["mwc_qa", "mwc-qa"].includes(databaseName) || !["127.0.0.1", "localhost"].includes(parsed.hostname)) {
  throw new Error("Refusing database: use local PostgreSQL at localhost/127.0.0.1 with database name exactly mwc_qa or mwc-qa.");
}
if (process.env.QA_PROVISION_CONFIRM !== "CREATE_30_QA_USERS") {
  throw new Error("Set QA_PROVISION_CONFIRM=CREATE_30_QA_USERS to authorize this QA-only operation.");
}

const roles = [
  ["SUPER_ADMIN", "Super Administrator", "QA Super Administrator"],
  ["ISP_ADMIN", "ISP Administrator", "QA ISP Administrator"],
  ["FINANCE_MANAGER", "Finance Manager", "QA Finance Manager"],
  ["NETWORK_ADMIN", "Network Administrator", "QA Network Administrator"],
  ["MARKETING_MANAGER", "Marketing Manager", "QA Marketing Manager"],
  ["SUPPORT_MANAGER", "Customer Support Manager", "QA Support Manager"],
  ["SUPPORT_AGENT", "Customer Support Agent", "QA Support Agent"],
  ["AGENT_MANAGER", "Agent Manager", "QA Agent Manager"],
  ["AGENT", "Channel Agent", "QA Channel Agent"],
  ["AUDITOR", "Auditor", "QA Auditor"],
];
const prisma = new PrismaClient();
const credentials = [];
const password = () => randomBytes(24).toString("base64url") + "aA1!";
const emailFor = (role, n) => `qa+${role.toLowerCase()}-${n}@mwc.invalid`;

try {
  // Three independent, active QA agencies permit meaningful agent-isolation tests.
  const agencies = [];
  for (let n = 1; n <= 3; n++) {
    const code = `QA-AG-${String(n).padStart(3, "0")}`;
    const agency = await prisma.agent.upsert({
      where: { code },
      create: {
        code, businessName: `QA Agency ${n}`, contactName: `QA Agent Contact ${n}`,
        phone: `+2348000000${String(n).padStart(3, "0")}`,
        email: `agency-${n}@mwc.invalid`, region: "QA-LAGOS", status: "ACTIVE",
        commissionRate: 0.1,
      },
      update: { status: "ACTIVE" },
      select: { id: true, code: true },
    });
    agencies.push(agency);
  }

  for (const [code, name, label] of roles) {
    await prisma.role.upsert({
      where: { code },
      create: { code, name, description: `QA role: ${name}` },
      update: {},
    });
    for (let n = 1; n <= 3; n++) {
      const email = emailFor(code, n);
      const secret = password();
      const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
      const data = {
        name: `${label} ${n}`, email, roleCode: code,
        passwordHash: hashPassword(secret), status: "ACTIVE",
        agentId: code === "AGENT" ? agencies[n - 1].id : null,
      };
      if (existing) {
        await prisma.user.update({ where: { email }, data });
        // Invalidate any sessions from a previous provisioning run.
        await prisma.userSession.updateMany({ where: { userId: existing.id, revokedAt: null }, data: { revokedAt: new Date() } });
      } else {
        await prisma.user.create({ data });
      }
      credentials.push({ name: data.name, email, role: code, agency: code === "AGENT" ? agencies[n - 1].code : "", password: secret });
    }
  }

  const counts = await prisma.user.groupBy({ by: ["roleCode"], where: { email: { endsWith: "@mwc.invalid" } }, _count: { _all: true } });
  for (const [role] of roles) {
    const count = counts.find(x => x.roleCode === role)?._count._all ?? 0;
    if (count !== 3) throw new Error(`Post-provision verification failed for ${role}: expected 3, found ${count}`);
  }
  const output = resolve(process.env.QA_CREDENTIALS_FILE || `./qa-staff-credentials-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
  const csv = ["name,email,role,agency,password", ...credentials.map(x =>
    [x.name, x.email, x.role, x.agency, x.password].map(v => `"${String(v).replaceAll('"', '""')}"`).join(",")
  )].join("\n") + "\n";
  await writeFile(output, csv, { flag: "wx", mode: 0o600 });
  await chmod(output, 0o600);
  console.log(`Verified 30 QA users (3 per role). Credentials saved to ${output} with mode 0600.`);
  console.log("Store the credentials securely, then delete the local CSV after importing them into your password manager.");
} finally {
  await prisma.$disconnect();
}
