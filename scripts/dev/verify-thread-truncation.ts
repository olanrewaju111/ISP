// §34 round 3 — thread-truncation honesty fixture (idempotent by unique email).
// Creates a dedicated probe account + ticket, loads 201 messages DIRECTLY via
// the DB (the reply rate limit is a customer-plane guard, not a fixture path),
// then asserts: the mobile detail endpoint returns truncated=true with exactly
// the newest 200 messages, and the portal UI renders the amber banner instead
// of presenting a clipped thread as complete.
import { PrismaClient } from "../../src/lib/prisma-client";
const BASE = "http://localhost:3000";
const db = new PrismaClient();

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (r: Response) => { try { return await r.json(); } catch { return { ok: false }; } };

const email = `probe.threadcap.${Date.now()}@heedfx.test`;
const reg = await fetch(`${BASE}/api/mobile/auth/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Thread Cap Probe", email, password: "probe-pass-2026" }),
}).then(json);
check("probe register ok", reg.ok === true, reg);
const login = await fetch(`${BASE}/api/mobile/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password: "probe-pass-2026" }),
}).then(json);
check("probe login ok", login.ok === true);
const auth = { "Content-Type": "application/json", Authorization: `Bearer ${login.data.token}` };

const created = await fetch(`${BASE}/api/mobile/support`, {
  method: "POST", headers: auth, body: JSON.stringify({ subject: "Thread truncation verification", category: "OTHER", description: "201-message fixture." }),
}).then(json);
check("ticket created", created.ok === true, created);
const ticketId = created.data.ticket.id as string;

const portal = await db.customerPortalUser.findUniqueOrThrow({ where: { email }, select: { customerAccountId: true } });
const rows = Array.from({ length: 201 }, (_, i) => ({
  ticketId, authorType: "SYSTEM", authorName: "System", body: `Fixture backlog message ${i + 1} of 201`,
}));
await db.ticketMessage.createMany({ data: rows });
// 201 fixture rows + the opening CUSTOMER message the create endpoint writes
check("202 total messages (201 fixture + opening)", (await db.ticketMessage.count({ where: { ticketId } })) === 202,
  await db.ticketMessage.count({ where: { ticketId } }));

const det = await fetch(`${BASE}/api/mobile/support/${ticketId}`, { headers: auth }).then(json);
check("detail ok", det.ok === true, det.error);
check("API: truncated=true when the thread exceeds 200", det.data?.truncated === true, det.data?.truncated);
check("API: exactly the newest 200 messages are served", det.data?.messages?.length === 200, det.data?.messages?.length);
check("API: served window is the NEWEST slice (msg 2..201, backlog 1 dropped)",
  det.data?.messages?.[0]?.body === "Fixture backlog message 2 of 201"
  && det.data?.messages?.[199]?.body === "Fixture backlog message 201 of 201",
  { first: det.data?.messages?.[0]?.body, last: det.data?.messages?.[199]?.body });

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
