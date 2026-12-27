// Seed 2 illustrative "other device" sessions on the DEMO AGENT so the §37
// Devices & sign-in card has rows to render in browser screenshots. Harness
// fixture only — tokens are hashed dummies, never live credentials.
import { PrismaClient } from "../../src/lib/prisma-client";
import { hashSessionToken } from "@/lib/session-token";

const db = new PrismaClient();
const EMAIL = "agent.freedomnet@heedfx.ng";
const user = await db.user.findUnique({ where: { email: EMAIL } });
if (!user) { console.log("no demo agent user"); process.exit(1); }
const now = Date.now();
const devices = [
  { ua: "Chrome · Windows (a37 screenshot seed)", ua_raw: "Mozilla/5.0 (Windows NT 10.0) Chrome/126.0 — a37 seed", ip: "10.77.9.1", ageMin: 40 },
  { ua: "Firefox · Linux (a37 screenshot seed)", ua_raw: "Mozilla/5.0 (X11; Linux) Firefox/128.0 — a37 seed", ip: "10.77.9.2", ageMin: 12 },
];
for (const [i, d] of devices.entries()) {
  await db.userSession.create({
    data: {
      token: hashSessionToken(`a37-shot-${now}-${i}`),
      userId: user.id,
      userAgent: d.ua_raw,
      ipAddress: d.ip,
      createdAt: new Date(now - d.ageMin * 60_000),
      expiresAt: new Date(now + 30 * 60_000),
    },
  });
}
const live = await db.userSession.count({ where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } } });
console.log(`live demo-agent sessions now: ${live}`);
await db.$disconnect();
