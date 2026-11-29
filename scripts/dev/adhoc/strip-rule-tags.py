#!/usr/bin/env python3
"""App-wide rule-tag cleanup (user's request after the sales-receipt fix).

Removes internal engineering tags (FR-xxx-nnn / BR-nnn / Stage 3 A1/A2 /
spec section refs / doc IDs) from USER-VISIBLE UI strings across the web
console, the customer portal page and the Flutter wallet note. Each pair
below is an exact (file, old, new) with expected occurrence count; the
script fails loudly on any mismatch so nothing is silently skipped.

Scope guard: API routes are intentionally NOT touched — their tagged
error messages are asserted by scripts/dev/verify-*. Code comments keep
their traceability tags.
"""
from pathlib import Path

ROOT = Path("/home/z/my-project")

E = [
    # --- src/app/portal/page.tsx (customer portal) ---
    ("src/app/portal/page.tsx", "Customer self-service portal (UI-UX §6)", "Customer self-service portal", 1),
    ("src/app/portal/page.tsx", "Promotional balances (separate from paid data — BR-017):", "Promotional balances (separate from paid data):", 1),
    ("src/app/portal/page.tsx", "ads are strictly opt-in (BR-042).", "ads are strictly opt-in.", 1),
    ("src/app/portal/page.tsx", "(full-or-nothing debit, BR-010). If funds are insufficient", "(full-or-nothing debit). If funds are insufficient", 1),
    ("src/app/portal/page.tsx", "Buy internet — instant activation from your wallet (BR-007/008)", "Buy internet — instant activation from your wallet", 1),
    ("src/app/portal/page.tsx", "Auto-renew this plan (full-or-nothing debit, BR-010)", "Auto-renew this plan (full-or-nothing debit)", 1),
    ("src/app/portal/page.tsx", "Wallet balance (separate from data bundles — BR-008)", "Wallet balance (separate from data bundles)", 1),

    # --- audit-view ---
    ("src/components/isp/audit-view.tsx", 'sub="append-only (§12)"', 'sub="append-only"', 1),

    # --- settings-view ---
    ("src/components/isp/settings-view.tsx", "session(s) revoked (FR-IAM-008)", "session(s) revoked", 1),
    ("src/components/isp/settings-view.tsx", "Staff &amp; role administration (FR-IAM-004/005)", "Staff &amp; role administration", 1),
    ("src/components/isp/settings-view.tsx", "Active staff sessions (FR-IAM-008)", "Active staff sessions", 1),
    ("src/components/isp/settings-view.tsx", "New staff user (audited, FR-IAM-004)", "New staff user (audited)", 1),
    ("src/components/isp/settings-view.tsx", "stored hashed (FR-IAM-006).", "stored hashed.", 1),
    ("src/components/isp/settings-view.tsx", "Template ${code} updated (FR-NTF-007)", "Template ${code} updated", 1),
    ("src/components/isp/settings-view.tsx", '"Changes are permission-gated (FR-IAM-010) and audited"', '"Changes are permission-gated and audited"', 1),
    ("src/components/isp/settings-view.tsx", "Notification templates (FR-NTF-007)", "Notification templates", 1),
    ("src/components/isp/settings-view.tsx", "Role permission matrix (FR-IAM-002/003)", "Role permission matrix", 1),

    # --- agents-view ---
    ("src/components/isp/agents-view.tsx", 'sub="agent wallet balances (Stage 3 A1)"', 'sub="agent wallet balances"', 1),
    ("src/components/isp/agents-view.tsx", "Wholesale channel — BR-012: purchase inventory before resale (FR-AGT)", "Wholesale channel — purchase inventory before resale", 1),
    ("src/components/isp/agents-view.tsx", "${a.businessName} approved (FR-AGT-003)", "${a.businessName} approved", 1),
    ("src/components/isp/agents-view.tsx", "Agent onboarded with PENDING status (FR-AGT-003)", "Agent onboarded with PENDING status", 1),
    ("src/components/isp/agents-view.tsx", "Onboard agent (FR-AGT-001)", "Onboard agent", 1),
    ("src/components/isp/agents-view.tsx", "Monthly purchase limit (₦, FR-AGT-007)", "Monthly purchase limit (₦)", 1),
    ("src/components/isp/agents-view.tsx", "Record wallet funding — {agent.businessName} (Stage 3 A1)", "Record wallet funding — {agent.businessName}", 1),
    ("src/components/isp/agents-view.tsx", "Wholesale purchase — {agent.businessName} (FR-VCH-005)", "Wholesale purchase — {agent.businessName}", 1),

    # --- network-view ---
    ("src/components/isp/network-view.tsx", "${data?.interimIntervalSec ?? 300}s (BR-021)", "${data?.interimIntervalSec ?? 300}s", 1),
    ("src/components/isp/network-view.tsx", 'sub="recent (FR-RAD-004..006)"', 'sub="recent"', 1),
    ("src/components/isp/network-view.tsx", "BR-025: gateway-specific functionality isolated behind adapters · BR-023: strict quota needs NAS-side enforcement", "Gateway-specific functionality is isolated behind adapters · strict quota needs NAS-side enforcement", 1),
    ("src/components/isp/network-view.tsx", "Speed profiles (gateway policies, FR-GW-003)", "Speed profiles (gateway policies)", 1),
    ("src/components/isp/network-view.tsx", "Accounting stream (idempotent, BR-020)", "Accounting stream (idempotent)", 1),
    ("src/components/isp/network-view.tsx", "Enforcement log (FR-GW-006)", "Enforcement log", 1),
    ("src/components/isp/network-view.tsx", "Register NAS device (BR-025)", "Register NAS device", 1),
    ("src/components/isp/network-view.tsx", "(write-only, BR-024 real enforcement)", "(write-only, real enforcement)", 1),
    ("src/components/isp/network-view.tsx", "New speed profile (FR-GW-003)", "New speed profile", 1),

    # --- reports-view ---
    ("src/components/isp/reports-view.tsx", "export opened (audited, BR-040)", "export opened (audited)", 1),
    ("src/components/isp/reports-view.tsx", "is approved (report §4.4).", "is approved.", 1),
    ("src/components/isp/reports-view.tsx", "(ch.5 — aggregate-only, BR-041)", "(aggregate-only)", 1),
    ("src/components/isp/reports-view.tsx", 'sub="of active subscriptions (BR-009)"', 'sub="of active subscriptions"', 1),
    ("src/components/isp/reports-view.tsx", "(volume metrics — never nets against revenue, BR-019)", "(volume metrics — never nets against revenue)", 1),
    ("src/components/isp/reports-view.tsx", "(§6.3 — funding is a liability, revenue is earned value)", "(funding is a liability, revenue is earned value)", 1),
    ("src/components/isp/reports-view.tsx", "(§6.5 — balances equal ledger replay)", "(balances equal ledger replay)", 1),
    ("src/components/isp/reports-view.tsx", "Exception taxonomy (§6.7)", "Exception taxonomy", 1),
    ("src/components/isp/reports-view.tsx", 'sub="FR-USG-001..003 aggregates"', 'sub="usage aggregates"', 1),
    ("src/components/isp/reports-view.tsx", "Agent channel economics (FR-VCH-013 margin report)", "Agent channel economics (margin report)", 1),

    # --- finance-view ---
    ("src/components/isp/finance-view.tsx", "Callback deduplicated (FR-PAY-004) — payment already", "Callback deduplicated — payment already", 1),
    ("src/components/isp/finance-view.tsx", "FR-PAY-002/003: only verified provider callbacks move money", "Only verified provider callbacks move money", 1),
    ("src/components/isp/finance-view.tsx", 'verified webhook (FR-PAY-003)"', 'verified webhook"', 1),
    ("src/components/isp/finance-view.tsx", 'title="FR-PAY-008: refund to customer wallet (audited)"', 'title="Refund to customer wallet (audited)"', 1),
    ("src/components/isp/finance-view.tsx", "full amount or nothing (BR-010); external settlement", "full amount or nothing; external settlement", 1),
    ("src/components/isp/finance-view.tsx", "FR-WAL-011: wallet balances are separate from data entitlements", "Wallet balances are separate from data entitlements", 1),
    ("src/components/isp/finance-view.tsx", "Ledger — append-only (§12: financial records never overwritten)", "Ledger — append-only (financial records never overwritten)", 1),
    ("src/components/isp/finance-view.tsx", "FR-PAY-008: the provider refund rail is attempted first", "The provider refund rail is attempted first", 1),
    ("src/components/isp/finance-view.tsx", "Type (FR-WAL-012 permission + audit)", "Type (permission-gated, audited)", 1),
    ("src/components/isp/finance-view.tsx", "Refund (FR-WAL-013)", "Refund", 1),
    ("src/components/isp/finance-view.tsx", "awaiting provider callback (FR-PAY-003)", "awaiting provider callback", 1),
    ("src/components/isp/finance-view.tsx", "server-to-server verification (FR-PAY-002/003).", "server-to-server verification.", 1),
    ("src/components/isp/finance-view.tsx", "Initiate provider payment (FR-PAY-001)", "Initiate provider payment", 1),
    ("src/components/isp/finance-view.tsx", "auto-activate subscriptions (BR-007).", "auto-activate subscriptions.", 1),

    # --- login-gate ---
    ("src/components/isp/login-gate.tsx", "Server-side RBAC on every operation (FR-IAM-007)", "Server-side RBAC on every operation", 1),
    ("src/components/isp/login-gate.tsx", "HFX-ISP-SRS-001 · Demo environment · Lagos, Nigeria · NGN", "Demo environment · Lagos, Nigeria · NGN", 1),

    # --- dashboard-view ---
    ("src/components/isp/dashboard-view.tsx", "(300s interval per BR-021)", "(300s interval)", 1),

    # --- subscriptions-view ---
    ("src/components/isp/subscriptions-view.tsx", '"Renewed (BR-010/011)"', '"Renewed"', 1),
    ("src/components/isp/subscriptions-view.tsx", "Usage (FR-SUB-012 · separate paid vs promo per BR-008)", "Usage (separate paid vs promo)", 1),
    ("src/components/isp/subscriptions-view.tsx", "Auto-renew toggled (BR-009)", "Auto-renew toggled", 1),
    ("src/components/isp/subscriptions-view.tsx", "RADIUS sessions (BR-020)", "RADIUS sessions", 1),
    ("src/components/isp/subscriptions-view.tsx", "Lifecycle history (FR-SUB-011)", "Lifecycle history", 1),
    ("src/components/isp/subscriptions-view.tsx", "New subscription (FR-SUB-001)", "New subscription", 1),
    ("src/components/isp/subscriptions-view.tsx", "Product (eligibility validated per FR-SUB-002)", "Product (eligibility validated)", 1),
    ("src/components/isp/subscriptions-view.tsx", "Scheduled (BR-005/006)", "Scheduled", 1),
    ("src/components/isp/subscriptions-view.tsx", "Auto-renewal (BR-009)", "Auto-renewal", 1),

    # --- customers-view ---
    ("src/components/isp/customers-view.tsx", "Customer suspended (FR-CUS-006)", "Customer suspended", 1),
    ("src/components/isp/customers-view.tsx", "<b>Possible duplicate (FR-CUS-008):</b>", "<b>Possible duplicate:</b>", 1),
    ("src/components/isp/customers-view.tsx", "Ledger (FR-WAL-014)", "Ledger", 1),
    ("src/components/isp/customers-view.tsx", "<b>Duplicate warning (FR-CUS-008):</b>", "<b>Duplicate warning:</b>", 1),
    ("src/components/isp/customers-view.tsx", "New service (FR-SVC-001)", "New service", 1),

    # --- products-view ---
    ("src/components/isp/products-view.tsx", "versioned terms per FR-PRD-007", "versioned terms", 1),
    ("src/components/isp/products-view.tsx", "Plan updated — commercial changes bump the version (FR-PRD-007)", "Plan updated — commercial changes bump the version", 1),
    ("src/components/isp/products-view.tsx", "Plan created with version 1 snapshot (FR-PRD-007)", "Plan created with version 1 snapshot", 1),
    ("src/components/isp/products-view.tsx", '"New plan (FR-PRD-001)"', '"New plan"', 1),
    ("src/components/isp/products-view.tsx", "Category (FR-PRD-003)", "Category", 1),
    ("src/components/isp/products-view.tsx", "Agent retail floor (₦, optional — Stage 3 A2)", "Agent retail floor (₦, optional)", 1),
    ("src/components/isp/products-view.tsx", "Agent retail ceiling (₦, optional — Stage 3 A2)", "Agent retail ceiling (₦, optional)", 1),
    ("src/components/isp/products-view.tsx", "FUP policy (FR-PRD-009)", "FUP policy", 1),
    ("src/components/isp/products-view.tsx", "Customer categories allowed (FR-PRD-005)", "Customer categories allowed", 1),
    ("src/components/isp/products-view.tsx", "Terms (disclosed before purchase — BR-030)", "Terms (disclosed before purchase)", 1),

    # --- promotions-view ---
    ("src/components/isp/promotions-view.tsx", 'sub="FR-PRO-008"', 'sub="approval-flagged"', 1),
    ("src/components/isp/promotions-view.tsx", "BR-017/019: promotional entitlements are separate from wallet and non-cashable", "Promotional entitlements are separate from wallet and non-cashable", 1),
    ("src/components/isp/promotions-view.tsx", "Entitlement grants (separate from wallet — BR-008)", "Entitlement grants (separate from wallet)", 1),
    ("src/components/isp/promotions-view.tsx", "New promotion (FR-PRO-001)", "New promotion", 1),
    ("src/components/isp/promotions-view.tsx", "Max redemptions (FR-PRO-006)", "Max redemptions", 1),
    ("src/components/isp/promotions-view.tsx", "Eligible customer types (FR-PRO-002)", "Eligible customer types", 1),
    ("src/components/isp/promotions-view.tsx", "Approval required (FR-PRO-008)", "Approval required", 1),
    ("src/components/isp/promotions-view.tsx", "kept separate from wallet (BR-017)", "kept separate from wallet", 1),
    ("src/components/isp/promotions-view.tsx", "Eligibility (FR-PRO-002), redemption limits (FR-PRO-006) and duplicates are enforced server-side.", "Eligibility, redemption limits and duplicates are enforced server-side.", 1),

    # --- agent-portal-view ---
    ("src/components/isp/agent-portal-view.tsx", 'sub="prepaid — buys debit it (Stage 3 A1)"', 'sub="prepaid — buys debit it"', 1),
    ("src/components/isp/agent-portal-view.tsx", "of ${naira(agent.purchaseLimitNaira, false)} (FR-AGT-007)", "of ${naira(agent.purchaseLimitNaira, false)}", 1),
    ("src/components/isp/agent-portal-view.tsx", "Prepaid wallet — append-only ledger (Stage 3 A1)", "Prepaid wallet — append-only ledger", 1),
    ("src/components/isp/agent-portal-view.tsx", "BR-013/BR-014: every voucher you own is traceable; recording a sale marks it SOLD — redemption happens later when the customer activates the code. A code cannot be redeemed twice (BR-015).", "Every voucher you own is traceable; recording a sale marks it SOLD — redemption happens later when the customer activates the code. A code cannot be redeemed twice.", 1),
    ("src/components/isp/agent-portal-view.tsx", "Inventory (cost snapshot preserved — FR-VCH-008)", "Inventory (cost snapshot preserved)", 1),
    ("src/components/isp/agent-portal-view.tsx", "purchase voucher inventory (BR-012)", "purchase voucher inventory", 1),
    ("src/components/isp/agent-portal-view.tsx", "My voucher codes (BR-013 — masked until sold)", "My voucher codes — masked until sold", 1),
    ("src/components/isp/agent-portal-view.tsx", "purchased codes appear here instantly (BR-012)", "purchased codes appear here instantly", 1),
    ("src/components/isp/agent-portal-view.tsx", '"Purchase received (FR-VCH-005)" : "Wholesale purchase (FR-VCH-005)"', '"Purchase received" : "Wholesale purchase"', 1),
    ("src/components/isp/agent-portal-view.tsx", "Custom sale price (₦, optional — Stage 3 A2)", "Custom sale price (₦, optional)", 1),
    ("src/components/isp/agent-portal-view.tsx", "My sales report (masked codes — BR-041)", "My sales report (masked codes)", 1),

    # --- vouchers-view ---
    ("src/components/isp/vouchers-view.tsx", "codes (FR-VCH-001/002)", "codes", 1),
    ("src/components/isp/vouchers-view.tsx", "random tokens (§9 Security) and stay masked", "random tokens and stay masked", 1),
    ("src/components/isp/vouchers-view.tsx", "Generate voucher batch (FR-VCH-001/002)", "Generate voucher batch", 1),
    ("src/components/isp/vouchers-view.tsx", "(BR-015 single redemption)", "(single redemption)", 1),
    ("src/components/isp/vouchers-view.tsx", "Redeem voucher (FR-VCH-010)", "Redeem voucher", 1),
    ("src/components/isp/vouchers-view.tsx", "rejected atomically (BR-015).", "rejected atomically.", 1),

    # --- advertising-view ---
    ("src/components/isp/advertising-view.tsx", '<span className="font-medium">FR-ADV-005:</span> advertising is an isolated domain', '<span className="font-medium">Isolation:</span> advertising is an isolated domain', 1),
    ("src/components/isp/advertising-view.tsx", '<span className="font-medium"> BR-042 privacy:</span> customer-app ads', '<span className="font-medium"> Privacy:</span> customer-app ads', 1),
    ("src/components/isp/advertising-view.tsx", 'sub="tracking (FR-ADV-004)"', 'sub="tracking"', 1),
    ("src/components/isp/advertising-view.tsx", "Statement export requested (audited, BR-040)", "Statement export requested (audited)", 1),
    ("src/components/isp/advertising-view.tsx", "accrued spend — cash settlement is a later-phase feature (BRD §16)", "accrued spend — cash settlement is a later-phase feature", 1),
    ("src/components/isp/advertising-view.tsx", "no customer identifiers (BR-042).", "no customer identifiers.", 1),
    ("src/components/isp/advertising-view.tsx", "approval workflow + four-eyes (BR-042)", "approval workflow + four-eyes", 1),
    ("src/components/isp/advertising-view.tsx", "Serve pixel URL copied (FR-ADV-004)", "Serve pixel URL copied", 1),
    ("src/components/isp/advertising-view.tsx", "a second reviewer must approve (four-eyes, BR-042)", "a second reviewer must approve (four-eyes)", 1),
    ("src/components/isp/advertising-view.tsx", "viewer hashes only (BR-042). URLs", "viewer hashes only. URLs", 1),

    # --- fup-view ---
    ("src/components/isp/fup-view.tsx", 'sub="versioned (FR-FUP-001)"', 'sub="versioned"', 1),
    ("src/components/isp/fup-view.tsx", 'sub="per subscription (BR-033)"', 'sub="per subscription"', 1),
    ("src/components/isp/fup-view.tsx", 'sub="BR-036 configurable"', 'sub="configurable"', 1),
    ("src/components/isp/fup-view.tsx", "BR-031/032: unlimited plans disclose FUP; reduced speed is the default post-threshold action", "Unlimited plans disclose FUP; reduced speed is the default post-threshold action", 1),
    ("src/components/isp/fup-view.tsx", "shared (BR-034)", "shared", 1),
    ("src/components/isp/fup-view.tsx", "FUP events (BR-037 failure logging)", "FUP events (failure logging)", 1),
    ("src/components/isp/fup-view.tsx", 'FUP policy created v1 (FR-FUP-001)', 'FUP policy created v1', 1),
    ("src/components/isp/fup-view.tsx", "New FUP policy (FR-FUP-001)", "New FUP policy", 1),
    ("src/components/isp/fup-view.tsx", "Measure (BR-028)", "Measure", 1),
    ("src/components/isp/fup-view.tsx", "Post action (BR-029)", "Post action", 1),
    ("src/components/isp/fup-view.tsx", "Throttle (BR-032 recommended)", "Throttle (recommended)", 1),

    # --- support-view ---
    ("src/components/isp/support-view.tsx", "Reply posted (FR-SUP-005)", "Reply posted", 1),
    ("src/components/isp/support-view.tsx", "Ticket assigned (FR-SUP-003)", "Ticket assigned", 1),
    ("src/components/isp/support-view.tsx", "Ticket escalated (FR-SUP-006)", "Ticket escalated", 1),
    ("src/components/isp/support-view.tsx", "Ticket created with SLA clock (FR-SUP-002)", "Ticket created with SLA clock", 1),
    ("src/components/isp/support-view.tsx", "New ticket (FR-SUP-001)", "New ticket", 1),

    # --- mobile app (user-visible wallet note) ---
    ("mobile/customer-app/lib/screens/wallet_tab.dart", "Payment is credited after the provider verifies your payment (FR-PAY-003).", "Payment is credited after the provider verifies your payment.", 1),
]

failures = []
changed_files = {}
for rel, old, new, expected in E:
    p = ROOT / rel
    text = p.read_text(encoding="utf-8")
    count = text.count(old)
    if count != expected:
        failures.append(f"MISMATCH {rel}: expected {expected} occurrence(s) of {old!r}, found {count}")
        continue
    if old == new:
        failures.append(f"NO-OP {rel}: old == new ({old!r})")
        continue
    p.write_text(text.replace(old, new), encoding="utf-8")
    changed_files[rel] = changed_files.get(rel, 0) + expected

if failures:
    print("FAILED — no partial trust:")
    for f in failures:
        print("  " + f)
    raise SystemExit(1)

print(f"OK — {len(E)} replacements across {len(changed_files)} files:")
for rel in sorted(changed_files):
    print(f"  {rel}: {changed_files[rel]}")
