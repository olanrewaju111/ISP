// Live endpoint probe — §41/§42 agent wallet funding instructions (RUNBOOK
// §41/§42). Verifies against the RUNNING dev server:
//   1. GET /api/agents/funding-account auth gate: anonymous → 401;
//   2. agent + staff GET shape: exactly the documented fields, configured=true
//      with the demo defaults, digits-only NUBAN, no extra keys;
//   3. write-path authorisation: AGENT PATCH settings → 403 (the agent plane
//      cannot repoint the payee), FINANCE_MANAGER PATCH → 403 (settings.write
//      is SUPER_ADMIN-only), SUPER_ADMIN allowed;
//   4. payload validation: letters/11-digit NUBAN → VALIDATION, 301-char note
//      → VALIDATION;
//   5. canonicalisation: "9876 5432 10" stores "9876543210" and the agent GET
//      reflects it IMMEDIATELY (proves the PATCH-time cache invalidation —
//      the old code left a 30s stale window);
//   6. unpublish semantics: empty bank name → configured=false on the agent
//      GET (server-computed, not client-decided);
//   7. audit trail: SETTING_UPDATE rows for the funding key;
//   8. admin visibility: the FUNDING rows appear in GET /api/settings so
//      finance can edit them;
//   9. §42 deleted-row semantics: a hard-deleted FUNDING row is "not
//      published" (configured=false, empty payee) and the GET never
//      resurrects it with the fictional demo defaults nor writes on read.
// Restores the demo values at the end — the probe is idempotent. The restore
// also repairs lazy-created rows that predate the category/label fix (first
// probe pass filed them under GENERAL).
import { PrismaClient } from "../../src/lib/prisma-client";
import { FUNDING_CATEGORY, FUNDING_DEMO, FUNDING_KEYS, FUNDING_SETTING_SPECS } from "../../src/lib/funding";

const BASE = "http://localhost:3000";
const db = new PrismaClient();
const AGENT_EMAIL = "agent.freedomnet@heedfx.ng";
const AGENT_PASS = "demo123";
const SUPER_EMAIL = "adebayo.ogundimu@heedfx.ng";
const SUPER_PASS = "demo123";
const FINANCE_EMAIL = "chinedu.okafor@heedfx.ng";
const FINANCE_PASS = "demo123";

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (res: Response) => { try { return await res.json(); } catch { return { ok: false, error: { code: "UNPARSEABLE" } }; } };
// Rate-limit-aware POST: login windows are shared across re-runs — wait the
// window out once on 429 instead of failing the check for harness reasons.
const post = async (path: string, body: unknown, cookie?: string): Promise<Response> => {
  let res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const j = await res.clone().json().catch(() => ({ ok: false, error: { code: "UNPARSEABLE" } }));
  if (!j.ok && j.error?.code === "RATE_LIMITED") {
    await new Promise((r) => setTimeout(r, 6100));
    res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  }
  return res;
};
const patch = async (path: string, body: unknown, cookie: string): Promise<Response> =>
  fetch(`${BASE}${path}`, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
const get = async (path: string, cookie?: string) =>
  fetch(`${BASE}${path}`, { headers: cookie ? { Cookie: cookie } : {} }).then(json);

const login = async (email: string, password: string) => {
  const res = await post("/api/auth/login", { email, password });
  const r = await json(res);
  return { ok: r.ok === true, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
};

// ---------------------------------------------------------------- logins
const agent = await login(AGENT_EMAIL, AGENT_PASS);
check("agent login ok", agent.ok && !!agent.cookie);
const superAdmin = await login(SUPER_EMAIL, SUPER_PASS);
check("super admin login ok", superAdmin.ok && !!superAdmin.cookie);
const finance = await login(FINANCE_EMAIL, FINANCE_PASS);
check("finance manager login ok", finance.ok && !!finance.cookie);
if (!agent.ok || !superAdmin.ok || !finance.ok) {
  console.log("FAIL  fixture: demo logins unavailable — aborting");
  await db.$disconnect();
  process.exit(1);
}

// ============================================================ 1. auth gate
const anon = await get("/api/agents/funding-account");
check("anonymous GET → 401", anon.ok === false && anon.error?.code === "UNAUTHENTICATED", anon);

// ============================================================ 2. shape
const agentGet = await get("/api/agents/funding-account", agent.cookie);
check("agent GET ok", agentGet.ok === true, agentGet.error ?? agentGet.data);
const fg = agentGet.data as Record<string, unknown> | undefined;
check("shape: exactly the documented fields",
  fg && ["bankName", "accountName", "accountNumber", "note", "configured"].every((k) => k in fg)
    && Object.keys(fg).length === 5, Object.keys(fg ?? {}));
check("configured=true with demo defaults", fg?.configured === true, fg?.configured);
check("account number is bare digits (NUBAN)", typeof fg?.accountNumber === "string" && /^\d{10}$/.test(fg.accountNumber), fg?.accountNumber);
check("payee fields non-empty", typeof fg?.bankName === "string" && fg.bankName.length > 0 && typeof fg?.accountName === "string" && fg.accountName.length > 0);
check("note is a non-empty string or null", fg?.note === null || (typeof fg?.note === "string" && fg.note.length > 0));

const staffGet = await get("/api/agents/funding-account", superAdmin.cookie);
check("staff GET ok + same shape", staffGet.ok === true
  && JSON.stringify(Object.keys(staffGet.data ?? {}).sort()) === JSON.stringify(["accountName", "accountNumber", "bankName", "configured", "note"]));

// ============================================================ 3. write gates
const agentWrite = await patch("/api/settings", { settingKey: "funding_account_number", value: "9999999999" }, agent.cookie);
check("AGENT PATCH funding key → 403", agentWrite.status === 403, { status: agentWrite.status });
const financeWrite = await patch("/api/settings", { settingKey: "funding_account_number", value: "9999999999" }, finance.cookie);
check("FINANCE_MANAGER PATCH → 403 (settings.write is SUPER_ADMIN-only)", financeWrite.status === 403, { status: financeWrite.status });
// The agent plane also cannot touch the UNPUBLISH rail (clearing the payee):
const agentUnpublish = await patch("/api/settings", { settingKey: "funding_bank_name", value: "" }, agent.cookie);
check("AGENT cannot unpublish either → 403", agentUnpublish.status === 403, { status: agentUnpublish.status });

// ============================================================ 4. validation
const auditBefore = await db.auditLog.count({ where: { action: "SETTING_UPDATE", entityType: "SystemSetting" } });
const badNuban = await patch("/api/settings", { settingKey: "funding_account_number", value: "abc" }, superAdmin.cookie);
check("letters → VALIDATION", badNuban.status === 422 || badNuban.status === 400, { status: badNuban.status });
const badBody = await json(badNuban);
check("validation message names the NUBAN rule", String(badBody?.error?.message ?? "").includes("10-digit NUBAN"), badBody?.error);
const longNuban = await patch("/api/settings", { settingKey: "funding_account_number", value: "01234567890" }, superAdmin.cookie);
check("11 digits → rejected", longNuban.status === 422 || longNuban.status === 400);
const longNote = await patch("/api/settings", { settingKey: "funding_account_note", value: "x".repeat(301) }, superAdmin.cookie);
check("301-char note → rejected", longNote.status === 422 || longNote.status === 400);
const unknownKey = await patch("/api/settings", { settingKey: "funding_routing_number", value: "9" }, superAdmin.cookie);
check("unknown funding_* key → rejected (no pass-through)", unknownKey.status === 422 || unknownKey.status === 400);
check("no audit rows from rejected writes",
  (await db.auditLog.count({ where: { action: "SETTING_UPDATE", entityType: "SystemSetting" } })) === auditBefore);

// ============================================================ 5. canonicalise + cache invalidation
const auditBeforeCanonical = await db.auditLog.count({ where: { action: "SETTING_UPDATE", entityType: "SystemSetting", entityId: "funding_account_number" } });
const spaced = await patch("/api/settings", { settingKey: "funding_account_number", value: "9876 5432 10" }, superAdmin.cookie);
const spacedBody = await json(spaced);
check("spaced NUBAN accepted", spaced.ok === true, spacedBody);
check("stored value canonicalised to bare digits", spacedBody?.data?.setting?.value === "9876543210", spacedBody?.data?.setting);
const afterEdit = await get("/api/agents/funding-account", agent.cookie);
check("agent GET reflects the edit IMMEDIATELY (cache invalidated)", afterEdit.data?.accountNumber === "9876543210", afterEdit.data?.accountNumber);
check("SETTING_UPDATE audited for the funding key",
  (await db.auditLog.count({ where: { action: "SETTING_UPDATE", entityType: "SystemSetting", entityId: "funding_account_number" } })) === auditBeforeCanonical + 1);

// ============================================================ 6. unpublish semantics
const unpublish = await patch("/api/settings", { settingKey: "funding_bank_name", value: "   " }, superAdmin.cookie);
check("empty bank name accepted = unpublish", unpublish.ok === true);
const afterUnpublish = await get("/api/agents/funding-account", agent.cookie);
check("configured=false is computed server-side", afterUnpublish.data?.configured === false && afterUnpublish.data?.bankName === "", afterUnpublish.data);

// ============================================================ 7. admin visibility + restore
// Fixture repair FIRST: rows created by the pre-fix lazy path sit under
// GENERAL with the raw key as label — refile them, then assert the admin view.
for (const spec of FUNDING_SETTING_SPECS) {
  await db.systemSetting.upsert({
    where: { key: spec.key },
    create: { key: spec.key, value: FUNDING_DEMO[spec.key], category: FUNDING_CATEGORY, label: spec.label, updatedBy: "system" },
    update: { category: FUNDING_CATEGORY, label: spec.label },
  });
}
const settingsGet = await get("/api/settings", superAdmin.cookie);
const fundingRows = (settingsGet.data?.settings ?? []).filter((s: { key: string }) => s.key.startsWith("funding_"));
check("FUNDING rows visible in admin settings", fundingRows.length === 4, fundingRows.map((s: { key: string }) => s.key));
check("funding rows categorised FUNDING with labels",
  fundingRows.every((s: { category: string; label?: string }) => s.category === FUNDING_CATEGORY && !!s.label),
  fundingRows.map((s: { key: string; category: string; label?: string }) => ({ k: s.key, c: s.category, l: s.label })));
// Restore the demo values so the probe is idempotent and the demo dashboard
// stays populated after the sweep.
for (const spec of FUNDING_SETTING_SPECS) {
  const res = await patch("/api/settings", { settingKey: spec.key, value: FUNDING_DEMO[spec.key] }, superAdmin.cookie);
  check(`restore ${spec.key}`, res.ok === true);
}
const restored = await get("/api/agents/funding-account", agent.cookie);
check("agent GET back to demo defaults + configured", restored.data?.accountNumber === "0123456789" && restored.data?.configured === true, restored.data);

// ============================================================ 8. §42 deleted row = unpublished, NEVER resurrected
// The pre-§42 GET lazily re-created a hard-deleted FUNDING row with the
// FICTIONAL demo payee and served it to every agent — a deleted payee
// silently resurrected as a demo NUBAN with no admin action and no audit.
// Now: missing row reads as empty → configured=false → contact-finance empty
// state, and the GET must not write (the row must still be absent after the
// agent hits the endpoint). Cleanup restores via DB upsert because PATCH
// /api/settings 404s on a missing row — another reason GET-side resurrection
// was the wrong repair path.
await db.systemSetting.delete({ where: { key: FUNDING_KEYS.bankName } }).catch(() => null);
const afterDelete = await get("/api/agents/funding-account", agent.cookie);
check("deleted row → configured=false (server-computed)", afterDelete.data?.configured === false, afterDelete.data);
check("deleted row → bank name reads empty, not the demo value", afterDelete.data?.bankName === "", afterDelete.data?.bankName);
await get("/api/agents/funding-account", agent.cookie); // second read: must stay a pure read
const resurrected = await db.systemSetting.findUnique({ where: { key: FUNDING_KEYS.bankName } });
check("GET does not resurrect or re-create the deleted row", resurrected === null, resurrected);
await db.systemSetting.upsert({
  where: { key: FUNDING_KEYS.bankName },
  create: { key: FUNDING_KEYS.bankName, value: FUNDING_DEMO[FUNDING_KEYS.bankName], category: FUNDING_CATEGORY, label: FUNDING_SETTING_SPECS.find((s) => s.key === FUNDING_KEYS.bankName)?.label, updatedBy: "system" },
  update: { value: FUNDING_DEMO[FUNDING_KEYS.bankName] },
});
const afterRestore = await get("/api/agents/funding-account", agent.cookie);
check("restored row → demo payee + configured again", afterRestore.data?.configured === true && afterRestore.data?.bankName === FUNDING_DEMO[FUNDING_KEYS.bankName], afterRestore.data);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURES`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
