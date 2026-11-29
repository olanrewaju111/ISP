// GET /api/agents/funding-account — §41/§42: the wallet funding payee details
// for the agent dashboard. Agents fund their prepaid wallet by bank transfer,
// but the dashboard never said WHERE to send the money — the destination lived
// out-of-band in staff chat while the wallet card only said funding is
// "recorded by Heedfx staff against bank transfer references". The payee
// details are SystemSetting rows (category FUNDING) so finance publishes and
// corrects them without a deploy; writes go through PATCH /api/settings
// (settings.write → SUPER_ADMIN only) with NUBAN canonicalisation and audit.
//
// What these details ARE (§42 review): the COMPANY pay-in account for wallet
// funding — deliberately published to authenticated staff/agents, because an
// agent cannot fund a wallet without knowing the destination. It is not agent
// PII (the Agent model holds no bank fields; payouts settle out-of-band) and
// not another user's data, so no masking applies — the guardrails here are
// about scope and integrity, not visibility.
//
// Adversarial notes:
//  - requireUser, not public: the payload is company payment instructions for
//    authenticated staff/agent sessions, not a world-readable scraping target.
//  - Reads the DB fresh per request with an exact-key projection — never a
//    category query and never the getSetting cache (per-route module copies
//    made PATCH invalidations invisible here) — so an admin edit is visible
//    on the agent's next dashboard load, and no other setting can ride along
//    by accident (opt-in by code, not by naming convention).
//  - Agents cannot write any of this: the settings PATCH permission gate is
//    upstream (probe: AGENT PATCH → 403), so the agent plane is read-only by
//    construction.
//  - §42: strictly read-only GET. An earlier revision lazily re-created a
//    hard-deleted FUNDING row with the FICTIONAL demo defaults and served it
//    to every agent — a deleted payee would silently resurrect as a demo
//    NUBAN ("where to send money") with no admin action and no audit row, and
//    the read endpoint wrote DB state (updatedBy "system"). Missing rows now
//    mean "not published": the value reads as empty, configured=false, and
//    the dashboard shows the honest contact-finance empty state. The seed
//    still creates all four rows at bootstrap, so the out-of-box demo is
//    unchanged; fixture repair belongs to the verify harness and the seed,
//    never to a GET.
//  - §42: Cache-Control: no-store — the payee NUBAN is sensitive financial
//    data; neither browsers nor shared proxies may retain it (matches the
//    mobile wallet statement export).
//  - Values are trimmed at read time and the configured flag is computed on
//    the server — the client never decides what counts as "published".
import { NextRequest } from "next/server";
import { requireUser, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { FUNDING_KEYS, fundingConfigured } from "@/lib/funding";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requireUser(req);
    // Exact-key projection — never a category query, so a future FUNDING key
    // cannot join this payload and no other setting can leak through it.
    const keys = Object.values(FUNDING_KEYS);
    const rows = await db.systemSetting.findMany({
      where: { key: { in: keys } },
      select: { key: true, value: true },
    });
    const stored = new Map(rows.map((r) => [r.key, r.value]));
    // Missing row = not published ("" → configured=false → contact-finance
    // empty state). Never fall back to FUNDING_DEMO here: the demo values are
    // a seed-time fixture, and a GET must not resurrect or write them.
    const read = (key: string): string => (stored.get(key) ?? "").trim();
    const bank = read(FUNDING_KEYS.bankName);
    const payee = read(FUNDING_KEYS.accountName);
    const nuban = read(FUNDING_KEYS.accountNumber);
    const note = read(FUNDING_KEYS.note);
    return ok(
      {
        bankName: bank,
        accountName: payee,
        accountNumber: nuban,
        note: note || null,
        configured: fundingConfigured(bank, payee, nuban),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });
}
