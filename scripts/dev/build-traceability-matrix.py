#!/usr/bin/env python3
"""
Heedfx ISP — Business Rule Traceability Matrix (BR-001..044 -> SRS FRs ->
implementation -> verification evidence). Closes the review report's Ch.9
recommendation ("living traceability matrix as first Stage 1 deliverable").

Output: download/Heedfx_BR_Traceability_Matrix.xlsx
Sheets: Overview | BR Matrix | FR Coverage | Verification Index
"""
import sys, os, math

XLSX_SKILL_DIR = "/home/z/my-project/skills/xlsx"
for sub in [XLSX_SKILL_DIR, os.path.join(XLSX_SKILL_DIR, "templates")]:
    if sub not in sys.path:
        sys.path.insert(0, sub)

from base import (FONT_NAME, HEADER_BOLD, PRIMARY, NEUTRAL_900, NEUTRAL_600,
                  ACCENT_POSITIVE, ACCENT_WARNING,
                  font_title, font_body, font_caption, font_subheader,
                  setup_sheet, style_header_row, style_data_row, style_total_row,
                  align_text, fill_data_row)
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment
from openpyxl.utils import get_column_letter

OUT = "/home/z/my-project/download/Heedfx_BR_Traceability_Matrix.xlsx"

# ---------------------------------------------------------------------------
# Data: BR-001..044 (BR-001..042 rule text verbatim from BRD v2.3 §23; BR-043/044
# are project-rule extensions recorded in Runbook §26/§28)
# (br_id, rule, theme, frs, implementation, verification, status)
# ---------------------------------------------------------------------------
V, I, G, D = "Verified", "Implemented", "Gated (Stage 3)", "Data model (Stage 8)"
P = "Partial"

BR_ROWS = [
    ("BR-001", "Each customer has a unique account identifier.", "CUS", "FR-CUS-001/002",
     "prisma/schema.prisma CustomerAccount (unique code); /api/customers CRUD; src/lib/customer-view.ts scoping",
     "Customers console view; mobile journey login/registration", V),
    ("BR-002", "A customer account may manage multiple services.", "CUS/SVC", "FR-CUS-004, FR-SVC-001",
     "Service.customerAccountId FK; /api/services + /api/mobile/services per-account listing",
     "Journey step 3 (services list); home dashboard service block", V),
    ("BR-003", "Each service has an independent identifier.", "SVC", "FR-SVC-001/002",
     "Service.code unique (HFX-S-0001) + networkIdentity; service routes",
     "RADIUS authorize resolves the service by identity on the wire", V),
    ("BR-004", "Subscriptions are associated with a customer and service.", "SUB", "FR-SUB-001/002",
     "src/lib/subscription.ts purchasePlan() binds account+service+product; Subscription FKs",
     "Journey purchases HFX-SUB-100009..100011 created on the owned service", V),
    ("BR-005", "Activation follows configured date and time.", "SUB", "FR-SUB-005",
     "purchasePlan() SCHEDULED mode stores scheduledActivationTime; activation honours due time",
     "Journey step 7: SCHEDULED 2026-12-01, activationTime echoed", V),
    ("BR-006", "Future-dated subscriptions cannot activate early.", "SUB", "FR-SUB-005/006",
     "purchasePlan() rejects past timestamps (SCHEDULED_TIME_INVALID, cites BR-006); state machine gates SCHEDULED -> ACTIVE by due time",
     "Negative guard exercised on the purchase path", V),
    ("BR-007", "Wallet funding does not activate a subscription.", "WAL", "FR-WAL-002",
     "src/lib/payments/settle.ts credits the wallet only - no subscription side effects on settlement",
     "Payments suite step 6: credit only, no subscription change", V),
    ("BR-008", "Wallet and data entitlements remain separate.", "WAL/SUB", "FR-WAL-014, FR-SUB-003",
     "Wallet (kobo ledger) vs Subscription (MB entitlement) as separate models; purchase debits wallet, entitlement created independently",
     "Journey paid purchase: exact debit + separate entitlement row", V),
    ("BR-009", "Auto-renewal is optional per subscription.", "REN", "FR-REN-001",
     "Subscription.autoRenew flag; POST /api/mobile/subscriptions/[id]/auto-renew",
     "Journey step 8: toggle on and off both directions", V),
    ("BR-010", "Renewal debits the full price or nothing.", "REN", "FR-REN-006",
     "src/lib/processors.ts renewal uses the atomic full-debit wallet engine (insufficient funds -> nothing debited)",
     "Auto-renew explanation payload surfaces FR-REN-006 semantics", V),
    ("BR-011", "Renewal is atomic and idempotent.", "REN", "FR-REN-007",
     "processors.ts renewal cycle with unique references + wallet duplicate-reference guard (FR-WAL-005/006)",
     "Implemented-rules suite: duplicate reference -> DUPLICATE_REFERENCE; renewal debit atomic (see also payments-suite dedup)", V),
    ("BR-012", "Agents purchase wholesale inventory before resale.", "AGT", "FR-AGT-001/003",
     "src/lib/voucher.ts agentPurchase: atomic FUNDED transfer — prepaid wallet debit (AGENT_STOCK ledger, review theme A decision 1) + status-guarded stock claims + optimistic FR-AGT-007 accumulator in ONE transaction; redemption of central stock refused (NOT_SOLD); Stage 3 go-live 2026-11-19",
     "Implemented-rules suite BR-012 rows (funded purchase, purchase-before-resale gate, limit, unfunded atomicity, concurrent-purchase race) + adversarial AX-51..57 HTTP trade path", V),
    ("BR-013", "Voucher ownership is traceable.", "VCH", "FR-VCH-001/003",
     "Voucher model (batch, soldBy, owner, status trail); src/lib/voucher.ts",
     "Implemented-rules suite: GENERATED -> PURCHASED_BY_AGENT trail with owner + batch recorded", V),
    ("BR-014", "Voucher sale and redemption are distinct.", "VCH", "FR-VCH-005/008",
     "voucher.ts sell() vs redeem() as separate status transitions",
     "Implemented-rules suite: SOLD + SOLD_TO_CUSTOMER ledger, then REDEEMED + REDEEMED ledger as separate steps", V),
    ("BR-015", "A voucher cannot be redeemed twice.", "VCH", "FR-VCH-006/009",
     "voucher.ts single-redeem status guard (atomic updateMany claim)",
     "Implemented-rules suite: double redemption -> ALREADY_USED from both SOLD and PURCHASED states", V),
    ("BR-016", "Agent access is restricted to authorised inventory and records.", "AGT/IAM", "FR-AGT-007, FR-IAM-007",
     "rbac AGENT role (agent.portal only); routes force ownerAgentId server-side on every read; cross-agent purchase/sell 403 walls; codes masked outside the sale receipt; central batch metadata hidden; engine binds stock to the owning agent",
     "Implemented-rules suite BR-016 row (engine owner-binding) + adversarial AX-51/52/53 (cross-agent 403 walls, redeem/generate denial, mask + owned-only metadata); Stage 3 go-live 2026-11-19", V),
    ("BR-017", "Promotional entitlements are separate from paid balances.", "PRO", "FR-PRO-002",
     "src/lib/promotions.ts grants are standalone entitlement records, never wallet rows",
     "Implemented-rules suite: entitlement row ACTIVE + promoDataMb on subscription; zero wallet-ledger rows; PROMO_GRANTED notification", V),
    ("BR-018", "Promotional access follows eligibility and validity rules.", "PRO", "FR-PRO-004/005/006",
     "promotions.ts eligibility evaluation with validity windows",
     "Implemented-rules suite: NOT_ELIGIBLE (customer-type criteria) + PROMO_WINDOW (outside validity)", V),
    ("BR-019", "Promotional benefits are non-cashable and non-transferable by default.", "PRO", "FR-PRO-008",
     "promotions.ts benefit grants never touch the wallet ledger",
     "Implemented-rules suite: re-grant -> ALREADY_ALLOCATED; structural: no credit path exists in promotions.ts", V),
    ("BR-020", "RADIUS events are processed with duplicate and ordering protection.", "RAD", "FR-RAD-008/009",
     "src/lib/network.ts processAccountingEvent(): counter-keyed dedupe (FR-RAD-008) + OUT_OF_ORDER / COUNTER_RESET anomalies (FR-RAD-009)",
     "Evidence test 7: duplicate Interim dropped, no row inserted", V),
    ("BR-021", "Initial Interim-Update recommendation is 300 seconds.", "RAD", "FR-RAD-004",
     "src/lib/aaa/radius.ts Acct-Interim-Interval default 300s (configurable)",
     "Wire test: attr 85 present in the Access-Accept", V),
    ("BR-022", "Start and Stop events are processed promptly.", "RAD", "FR-RAD-005",
     "POST /api/aaa/radius/accounting processes events synchronously; session state transitions immediate",
     "Evidence tests 5/8: START and STOP processed on receipt", V),
    ("BR-023", "Strict quota enforcement cannot rely solely on periodic accounting.", "RAD/GW", "FR-RAD-012, FR-GW-003",
     "src/lib/enforcement.ts QUOTA_APPLY + CoA speed change driven by FUP thresholds, independent of the interim cycle",
     "Implemented-rules suite: 105% threshold -> RESTRICTED + COA_SPEED_CHANGE with no accounting cycle involved", V),
    ("BR-024", "Gateway/NAS performs network enforcement.", "GW", "FR-GW-001/004",
     "authorize returns enforcement attributes (Session-Timeout, Idle-Timeout, WISPr, Mikrotik-Rate-Limit); the NAS applies them",
     "Wire test: attributes present in Access-Accept on the real NAS path", V),
    ("BR-025", "Gateway-specific functionality is isolated through adapters.", "GW", "FR-GW-006",
     "recordEnforcement(adapter) boundary in enforcement.ts; NAS-type adapters in the network stack",
     "Implemented-rules suite: MIKROTIK_API / OPNSENSE_API / RADIUS_COA rows tagged per adapter on one subscription", V),
    ("BR-026", "FUP is configurable per applicable product.", "FUP", "FR-FUP-001",
     "FupPolicy attached per product; /api/fup; src/lib/fup.ts engine",
     "FUP console view; product payloads carry the policy", V),
    ("BR-027", "FUP thresholds and periods are configurable.", "FUP", "FR-FUP-002",
     "FupPolicy.thresholdMb + period fields, per-product",
     "Product payloads expose both values", V),
    ("BR-028", "FUP supports download, upload or combined measurement.", "FUP", "FR-FUP-003",
     "FupPolicy.measure enum (DOWNLOAD / UPLOAD / COMBINED)",
     "measure field exposed in catalog payloads", V),
    ("BR-029", "Post-FUP actions are configurable.", "FUP", "FR-FUP-004",
     "postAction (THROTTLE/BLOCK) + postSpeedKbps; aaa/radius.ts maps FUP state to authorize speeds (cites BR-029/032)",
     "Authorize attributes + usage payload fupState", V),
    ("BR-030", "FUP terms must be disclosed before purchase.", "FUP/PRD", "FR-FUP-005, FR-PRD-007",
     "/api/mobile/products builds a plain-language disclosure string from the policy (UI-UX 6.11)",
     "Journey step 3: catalog carries FUP terms before purchase", V),
    ("BR-031", "Unlimited plans must not have undisclosed fixed caps.", "FUP/PRD", "FR-PRD-010, FR-FUP-005",
     "Disclosure mechanism on catalog payloads; products without caps disclose the no-cap condition in terms",
     "Implemented-rules suite: all no-allowance data products disclose no-cap terms (e.g. PRD-ENT-100 'No fair usage cap. SLA-backed.'); capped products carry FUP policies", V),
    ("BR-032", "Reduced speed is the recommended default post-FUP action for unlimited plans.", "FUP", "FR-FUP-006",
     "postAction defaults to THROTTLE with a reduced postSpeedKbps",
     "Implemented-rules suite: unlimited-plan policies THROTTLE@reduced speed; breach drove CoA throttle in the FUP test", V),
    ("BR-033", "FUP is normally per service or subscription.", "FUP", "FR-FUP-007",
     "Counters roll up per subscription session (network.ts -> subscription usage)",
     "Subscription usage counters in DB (journey usage block)", V),
    ("BR-034", "Shared FUP applies only when explicitly configured.", "FUP", "FR-FUP-008",
     "FUPPolicy.shared defaults to false; counters keyed per subscription+period",
     "Implemented-rules suite: FUPCounter per subscription + periodKey; policy shared=false", V),
    ("BR-035", "Promotional FUP treatment is configurable.", "FUP/PRO", "FR-FUP-015, FR-PRO-011",
     "Per-policy knob FUPPolicy.promoDataCountsTowardFup (FR-FUP-015): promo usage excluded by default (BR-008/017 adopted baseline, promo data tracked in its own column), counted only when the policy explicitly includes it; knob exposed via POST/GET /api/fup",
     "Implemented-rules suite: default policy excludes promo usage (promoDataUsedMb 1100 MB > 90% threshold -> counter 0, NORMAL); opted-in policy counts it (counter 1100 = 110%, RESTRICTED + CoA throttle); 1GB promo grant leaves dataUsedMb unchanged; API smoke 201/echo", V),
    ("BR-036", "FUP notifications are configurable at 50%, 75%, 90% and 100%.", "FUP/NTF", "FR-FUP-011, FR-NTF-006",
     "notifyThresholds JSON (default [50,75,90,100]) wired to deduped notifications; SMS channel at 90%+",
     "Implemented-rules suite: FUP_50 in-app at 60%, FUP_75/90 at 95% (SMS), FUP_100 at breach", V),
    ("BR-037", "FUP enforcement failures are logged and reconciled.", "FUP/GW", "FR-FUP-012/013/014",
     "EnforcementLog (status lifecycle PENDING|SUCCESS|FAILED|RETRYING|ESCALATED + attempts) + accounting anomaly rows",
     "Implemented-rules suite: SUCCESS/FAILED rows recorded with attempts; FAILED QUOTA_APPLY row available for reconciliation", V),
    ("BR-038", "FUP and congestion management are distinct.", "FUP", "FR-FUP-013",
     "No congestion coupling in the FUP engine; congestion owned by network operations (BRD 26)",
     "Implemented-rules suite: structural - no congestion logic in fup.ts / enforcement.ts", V),
    ("BR-039", "Financial transactions are auditable.", "WAL/PAY", "FR-WAL-014/015",
     "Append-only WalletLedger + src/lib/audit.ts correlation IDs on every money movement",
     "Payments suite balances; ledger rows in the journey", V),
    ("BR-040", "Privileged actions are permission-controlled and audited.", "IAM", "FR-IAM-007/008",
     "src/lib/rbac.ts role checks + audit() on privileged routes",
     "Audit rows recorded (e.g. RADIUS_AUTH_REJECT); finance login scoped", V),
    ("BR-041", "Customer data is accessible only to authorised users and services.", "CUS/IAM", "FR-CUS-010, FR-IAM-008",
     "rbac.ts + customer-view.ts scoping; /api/mobile/* own-records access enforced server-side",
     "Journey step 13: cross-tenant purchase attempt -> 404", V),
    ("BR-042", "Advertising must not compromise privacy or network security.", "ADV", "FR-ADV-001..005",
     "Stage-8 advertising domain: advertiser/campaign/placement schema + /api/advertising (four-eyes approval, targeting, budget caps), consent-gated serving with anonymised daily-rotating viewer hashes, SMS-footer surface, windowed analytics, accrued-spend billing statements with audited neutralized CSV export; zero wallet/network-auth rails (FR-ADV-005)",
     "Rules suite ADV-01..09 (lifecycle, serve, budget, CPC, privacy, sweep, SMS, billing, isolation) + adversarial AX-48..50 consent/serving layer + AX-61 privacy/permission walls", V),
    ("BR-043", "PPPoE subscriber credentials bind to the first CPE that dials them; a second device, or a second concurrent session on another NAS, is rejected (RouterOS only-one style).", "SVC/RAD", "FR-SVC-003, FR-RAD-005",
     "Runbook §26: Service.radiusSecret/boundDeviceIdentity/boundDeviceAt + RadiusSession; src/lib/aaa/radius.ts pppoeDeviceVerdict/splitFreshSessions (bind-on-first-use, only-one guard, stale reap) + pppoe-secret.ts; no migration, no new secret-bearing surface",
     "Unit: pppoe-device.test.ts verdict matrix + freshness windows + zombie split; live: verify-pppoe-one-device.ts 15/15 + verify-pppoe-connection.ts 26/26 ×2 on the real RADIUS rail", V),
    ("BR-044", "Verification codes are delivered to the customer's own contacts (WhatsApp + email via the Commtunnel gateway); the plaintext code exists only in the outbound message — never in the inbox, the audit trail, or storage.", "NTF/IAM", "FR-NTF-002/003, FR-CUS-004, FR-IAM-006",
     "Runbook §28: src/lib/otp.ts (sha256-at-rest h1: rows, masked recipients, code-free log builder), commtunnel.ts (env-gated adapter, hard timeout), otp-delivery.ts (WhatsApp+email policy, per-recipient budgets); register/reset/hotspot-register routes expose a masked delivery summary",
     "Unit: otp.test.ts 18/18 (digest vector, h1 4-segment + legacy normalisation, counter tail rewrite, structural redaction); live: verify-otp-delivery.ts 30/30 ×2 (wire shape, redaction, budgets, honest FAILED legs) — download/otp-delivery-acceptance.log", V),
]

# ---------------------------------------------------------------------------
# Data: SRS FR module coverage (18 modules, 196 FRs total per SRS v1.0)
# (module, domain, span, tagged, anchors, note)
# ---------------------------------------------------------------------------
FR_MODULES = [
    ("IAM", "Identity & access management", "FR-IAM-001..010", 7,
     "src/lib/auth.ts, rbac.ts, customer-auth.ts; /api/auth/*; /api/settings",
     "Session + RBAC core; contact verification and reset flows in mobile auth"),
    ("CUS", "Customer management", "FR-CUS-001..010", 5,
     "/api/customers*, customer-view.ts, customer-auth.ts",
     "Own-records enforcement (FR-CUS-010) verified by cross-tenant 404"),
    ("SVC", "Service provisioning", "FR-SVC-001..008", 3,
     "/api/services, /api/network, /api/mobile/services",
     "Service lifecycle + network identity; RADIUS resolution by service"),
    ("PRD", "Product catalog", "FR-PRD-001..010", 7,
     "/api/products, products-view.tsx, schema Product + FupPolicy",
     "Catalog with FUP policy linkage and disclosure strings"),
    ("SUB", "Subscriptions", "FR-SUB-001..018", 10,
     "src/lib/subscription.ts, /api/subscriptions, processors.ts",
     "State machine DRAFT->PENDING_PAYMENT->SCHEDULED->ACTIVE->...; NOW/SCHEDULED verified"),
    ("WAL", "Wallet", "FR-WAL-001..015", 13,
     "src/lib/wallet.ts, /api/wallets, settle.ts, /api/mobile/wallet*",
     "Atomic debit, insufficient-funds rejection, unique refs + dedup, ledger - verified"),
    ("REN", "Renewals", "FR-REN-001..013", 8,
     "processors.ts, auto-renew route, subscription.ts",
     "FR-REN-006/009 semantics surfaced verbatim in the app explanation"),
    ("PAY", "Payments", "FR-PAY-001..008", 6,
     "src/lib/payments/* (registry, flutterwave, simulated, settle), webhook route",
     "Flutterwave live request path proven; webhook signature guards verified"),
    ("AGT", "Agent commerce", "FR-AGT-001..008", 6,
     "/api/agents (+ prepaid wallet fund/summary), agent-portal-view.tsx, voucher.ts, rbac.ts",
     "Stage 3 go-live 2026-11-19: funded atomic purchase verified (rules BR-012/BR-016 + adversarial AX-51..57)"),
    ("VCH", "Vouchers", "FR-VCH-001..014", 7,
     "src/lib/voucher.ts, /api/vouchers",
     "Sale/redeem split with single-redeem guard; RADIUS voucher path"),
    ("PRO", "Promotions", "FR-PRO-001..013", 6,
     "src/lib/promotions.ts, /api/promotions",
     "Eligibility + validity; non-cashable, non-transferable grants"),
    ("FUP", "Fair usage policy", "FR-FUP-001..020", 6,
     "src/lib/fup.ts, /api/fup, mobile products disclosure",
     "Thresholds, periods, measure, post-action all configurable; disclosure verified"),
    ("RAD", "RADIUS / AAA", "FR-RAD-001..014", 8,
     "src/lib/aaa/radius.ts, /api/aaa/radius/*, network.ts, infra/freeradius",
     "Real FreeRADIUS 3.2.7 + rlm_rest acceptance run: 8/8 wire tests"),
    ("GW", "Gateway integration", "FR-GW-001..008", 3,
     "src/lib/enforcement.ts, network.ts",
     "Adapter boundary + enforcement log (FR-GW-006)"),
    ("USG", "Usage & reporting", "FR-USG-001..008", 2,
     "network.ts, /api/reports, reports-view.tsx",
     "Session/usage reporting; report module added per finding F-02"),
    ("NTF", "Notifications", "FR-NTF-001..007", 3,
     "/api/notifications, settings, wallet/promotions hooks",
     "Threshold + money-event notifications; 3 rows in the journey"),
    ("SUP", "Support", "FR-SUP-001..007", 5,
     "/api/support*, support-view.tsx, /api/mobile/support*",
     "Ticket create/reply/detail verified end-to-end (TKT-0010)"),
    ("ADV", "Advertising", "FR-ADV-001..005", 5,
     "/api/advertising, /api/advertising/analytics, /api/advertising/billing, /api/ads/*, schema Advertiser/AdvertisingCampaign/AdvertisementPlacement/AdImpression/AdClickEvent, advertising-view.tsx",
     "Stage-8 closed: four-eyes campaigns, consent-gated serving, windowed analytics, accrued-spend billing statements (cash settlement later-phase per BRD §16); ADV-* rules + AX-48..50/61"),
]

# ---------------------------------------------------------------------------
# Data: verification suite index
# (suite, scripts, scope, result, ref)
# ---------------------------------------------------------------------------
VERIFY_SUITES = [
    ("RADIUS wire acceptance (lab NAS)", "radius_lab_client.py + native freeradius -X",
     "Auth accept / wrong-password / unknown-user / voucher + accounting Start, Interim, duplicate Interim, Stop over real UDP with rlm_rest",
     "8/8 pass; duplicate dropped (FR-RAD-008); gigawords assembled (FR-RAD-011); NAS lab-nas ONLINE",
     "Evidence 1"),
    ("RADIUS DB state probes", "verify-radius-state.ts, verify-recent-sessions.ts, verify-dedup-timing.ts, verify-e2e-session.ts",
     "Session/event rows, anomalies, acct_unique session keys, dedup timing",
     "Sessions STOPPED with correct counters; anomalies recorded per event", "Evidence 1"),
    ("Payments suite", "verify-payments.sh",
     "10 checks: provider registry, FLW no-key guard, simulated initiate/confirm/duplicate, webhook signature, wallet balance",
     "503 PROVIDER_NOT_CONFIGURED; 401 SIGNATURE_INVALID; deduplicated credit", "Evidence 2"),
    ("Flutterwave live request path", "verify-flw-live-path.ts",
     "Real api.flutterwave.com POST /v3/payments + verify_by_reference with placeholder key",
     "Provider reached; PROVIDER_REJECTED / verify ERROR mapped cleanly - only the key value pending", "Evidence 2"),
    ("Customer mobile journey", "verify-mobile-journey.sh + verify-mobile-journey2.sh",
     "16-step journey: login, catalog, wallet, fund, buy NOW/SCHEDULED, paid debit, auto-renew, usage/FUP, payments, support, cross-tenant, registration",
     "All steps pass; 2 defects found and fixed during verification", "Evidence 3"),
    ("Negative paths", "verify-negatives.ts",
     "Suspended-service and guard behaviour checks",
     "Status verified in DB", "Runbook 4"),
    ("Console UI drives", "ui-verify.sh .. ui-verify5.sh",
     "Staff console views driven end-to-end with screenshots",
     "Views render on live data", "Runbook 4"),
    ("One-shot re-run", "verify-all.sh",
     "Boots Next.js + FreeRADIUS lab (idempotent) and re-runs every suite above",
     "Results identical after sandbox recycling", "Evidence 4"),
    ("Implemented-status rules suite", "verify-implemented-rules.ts",
     "Direct lib-level exercise of implemented business rules: renewal idempotency + full-or-nothing, voucher lifecycle (BR-013/014/015), BR-012 Stage 3 funded wholesale purchase (prepaid debit, purchase-before-resale gate, FR-AGT-007 limit, unfunded atomicity, concurrent-purchase race), BR-016 engine owner-binding, A2 retail bounds, promotion eligibility/non-cashability, FUP thresholds/notifications/enforcement/adapters, plus the data-rollover engine (ROL-*): per-cycle banking, grace units daily=hours / weekly=days / monthly=days, exclusion gates (free/promotional/unlimited/bonus/complimentary/reward/bundle/allocation), pool-first consumption, grace forfeit sweep",
     "56/56 PASS with zero wallet drift (customer + agent prepaid wallets reconciled to entry balances); live-configurable rollover grace settings exercised; self-healing fixtures clean up after runs", "Evidence 5, 9"),
    ("Adversarial security suite", "verify-adversarial.ts",
     "57 attack-surface checks: cross-role authorisation walls, mass-assignment/enum walls, brute-force rate limits, scrypt credential upgrade, OTP echo gate, portal IDOR probe, voucher expiry, input abuse, BR-042 advertising layer, Stage 3 trade path (cross-agent walls, redeem/generate denial, code masking + owned-only batch metadata, status/stock atomicity, concurrent purchase + sell races, agent prepaid wallet zero-drift tripwire)",
     "57/57 PASS (Evidence 8)", "Evidence 8"),
    ("Unit suite", "bun test scripts/dev/unit/",
     "Pure-logic contracts: rollover engine maths + hard-exclusion gate, voucher-code masking (BR-013), rate-limit verdicts, RESP2 wire codec, advertising billing maths, PPPoE device verdict matrix (BR-043), OTP wire format (BR-044: digests, h1 storage rows, masking, structural redaction)",
     "171/171 PASS; runs without the dev server", "Evidence 10, Runbook 26/28"),
    ("Production data layer", "build-postgres-schema.ts + infra/production compose",
     "PostgreSQL schema variant generated from the canonical schema (provider swap, portability guards) and validated offline with prisma validate; Redis-backed rate-limit store (REDIS_URL) with in-process degrade; compose stack postgres:16/redis:7/app/FreeRADIUS",
     "Schema variant valid (prisma validate); rate limiter covered by unit checks; bring-up sequence documented (infra/production/README.md)", "Evidence 10"),
    ("PPPoE planes (BR-043, Runbook §26/27)", "verify-pppoe-one-device.ts, verify-pppoe-connection.ts",
     "CPE binding, only-one session guard, zombie self-heal, credential summary/reveal/rotate on the real RADIUS rail; portal My-connection plane audited and secret-free",
     "15/15 + 26/26 (back-to-back ×2)", "Runbook 26, 27"),
    ("OTP delivery (BR-044, Runbook §28)", "otp.test.ts + verify-otp-delivery.ts",
     "Commtunnel WhatsApp+email dispatch: masked delivery summary, wire shape (bearer auth, raw recipients, code in message only), redaction (hashed-at-rest codes, code-free inbox/audit), per-recipient budgets, honest FAILED legs when unconfigured",
     "18/18 unit + 30/30 live, back-to-back ×2 — download/otp-delivery-acceptance.log", "Runbook 28"),
]

STATUS_COLOR = {V: ACCENT_POSITIVE, I: NEUTRAL_900, G: ACCENT_WARNING, D: ACCENT_WARNING, P: ACCENT_WARNING}

def est_lines(text, width):
    if not text:
        return 1
    return max(1, math.ceil(len(str(text)) / max(10, width - 2)))

def write_sheet(ws, title, headers, rows, widths, wrap_cols, status_col=None,
                freeze="B5", total_row_vals=None, caption=None):
    last_col = len(headers) + 1
    setup_sheet(ws, title=title, last_col=last_col)
    for ci, h in enumerate(headers, start=2):
        ws.cell(row=4, column=ci, value=h)
    style_header_row(ws, 4, 2, last_col)
    for ci, w in enumerate(widths, start=2):
        ws.column_dimensions[get_column_letter(ci)].width = w
    r = 5
    for i, row in enumerate(rows):
        for ci, val in enumerate(row, start=2):
            ws.cell(row=r, column=ci, value=val)
        style_data_row(ws, r, 2, last_col, i)
        # wrapped columns
        lines = 1
        for ci in wrap_cols:
            c = ws.cell(row=r, column=ci)
            c.alignment = Alignment(horizontal="left", vertical="top", wrap_text=True)
            lines = max(lines, est_lines(c.value, widths[ci - 2]))
        if status_col:
            c = ws.cell(row=r, column=status_col)
            c.font = Font(name=FONT_NAME, size=11, color=STATUS_COLOR.get(c.value, NEUTRAL_900))
            c.alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[r].height = max(22, min(72, lines * 14 + 8))
        r += 1
    if total_row_vals:
        for ci, val in enumerate(total_row_vals, start=2):
            ws.cell(row=r, column=ci, value=val)
        style_total_row(ws, r, 2, last_col)
        r += 1
    if caption:
        r += 1
        ws.cell(row=r, column=2, value=caption)
        ws.cell(row=r, column=2).font = font_caption()
        ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=last_col)
    ws.freeze_panes = freeze
    from openpyxl.worksheet.properties import PageSetupProperties
    ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
    ws.page_setup.orientation = "landscape"
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.print_title_rows = "4:4"
    return r

wb = Workbook()

# ---- Sheet 1: Overview -----------------------------------------------------
ws = wb.active
ws.title = "Overview"
ov_rows = [
    ("Purpose", "Living traceability matrix closing the loop between BRD business rules, SRS functional requirements, the implemented platform and the recorded verification evidence. Fulfils review report Chapter 9 (seed the matrix as the first Stage 1 deliverable) and the build-round constraint that all 42 business rules must map to implementation."),
    ("Source documents", "BRD v2.3 (HFX-ISP-BRD-001) - rule texts 23; SRS v1.0 (HFX-ISP-SRS-001) - 196 FRs across 18 modules; TAD v1.0 (HFX-ISP-TAD-001) - architecture; UI/UX v1.0 (HFX-ISP-UX-001) - customer app flows"),
    ("Implementation scope", "Next.js 16 modular monolith (src/), Prisma + SQLite data layer (prisma/), FreeRADIUS 3.2.7 with rlm_rest lab integration (infra/), Flutter customer app (mobile/customer-app)"),
    ("How to read the matrix", "One row per business rule (BR Matrix sheet): rule text verbatim from BRD 23; the SRS requirement families it decomposes into; the concrete implementation anchor (file -> mechanism); the verification that exercised it; and a status"),
    ("Status: Verified", "Exercised by a recorded verification suite with results in Heedfx_Verification_Evidence.md (see Verification Index sheet)"),
    ("Status: Implemented", "Code in place and exercised through API/console use during the build round; no dedicated suite step recorded"),
    ("Status: Gated (Stage 3)", "Agent commerce: implementation present and RBAC-scoped; rollout gated by the review decision register - currently unused: the Stage 3 gate closed 2026-11-19 (project-owner decision; theme A directions adopted) and both rows are Verified"),
    ("Status: Data model (Stage 8)", "Advertising: isolated data domain + approval workflow only; full advertising scope deferred by the decision register - currently unused: Stage 8 closed 2026-11-19 (campaign management, placement, analytics, billing accrued statements verified; cash settlement stays later-phase per BRD §16) and the row is Verified"),
    ("Status: Partial", "Mechanism verified in code with one explicit gap recorded - currently unused: no Partial rows remain (the BR-035 FR-FUP-015 knob was implemented and verified in this round)"),
    ("Summary counts", "See the totals row below - live COUNTIF formulas over the BR Matrix sheet"),
    ("Related deliverables", "Heedfx_ISP_Requirements_Review_Report.docx/.pdf (conditional go, 14 findings, 27 decisions); Heedfx_Dev_Runbook.md (operations); Heedfx_Verification_Evidence.md (test results)"),
    ("Maintained", "Update a row when its implementation or evidence changes; keep exactly one row per BR and never renumber rules. Generated 2026-11-19 (Stage 8 advertising closure round)."),
]
write_sheet(ws, "Heedfx ISP - Business Rule Traceability Matrix (BR-001..042)",
            ["Item", "Detail"], ov_rows, [22, 96], wrap_cols=[3])

# totals row with live COUNTIF formulas over 'BR Matrix'
n = len(BR_ROWS)
first, last = 5, 4 + n
ws.cell(row=4 + len(ov_rows) + 2, column=2, value="Coverage")
ws.cell(row=4 + len(ov_rows) + 2, column=2).font = font_subheader()
tr = 4 + len(ov_rows) + 3
counts = [
    ("Rules total", f"='BR Matrix'!C{4+n+1}"),
    ("Verified", f"=COUNTIF('BR Matrix'!H{first}:H{last},\"{V}\")"),
    ("Implemented", f"=COUNTIF('BR Matrix'!H{first}:H{last},\"{I}\")"),
    ("Gated (Stage 3)", f"=COUNTIF('BR Matrix'!H{first}:H{last},\"{G}\")"),
    ("Data model (Stage 8)", f"=COUNTIF('BR Matrix'!H{first}:H{last},\"{D}\")"),
    ("Partial", f"=COUNTIF('BR Matrix'!H{first}:H{last},\"{P}\")"),
]
for ci, h in enumerate(["Status", "Count"], start=2):
    ws.cell(row=tr, column=ci, value=h)
style_header_row(ws, tr, 2, 3)
for i, (label, formula) in enumerate(counts):
    rr = tr + 1 + i
    ws.cell(row=rr, column=2, value=label)
    ws.cell(row=rr, column=3, value=formula)
    style_data_row(ws, rr, 2, 3, i)
    ws.cell(row=rr, column=3).alignment = Alignment(horizontal="right", vertical="center")

# ---- Sheet 2: BR Matrix ----------------------------------------------------
ws2 = wb.create_sheet("BR Matrix")
headers2 = ["BR", "Business rule (BRD 23 verbatim)", "SRS module(s)", "Key FRs",
            "Implementation anchor", "Verification", "Status"]
widths2 = [8, 34, 11, 16, 44, 30, 14]
total2 = ["Total", n, "", "", "", "", ""]
write_sheet(ws2, "Business Rules BR-001..044 - requirement -> implementation -> verification",
            headers2, BR_ROWS, widths2, wrap_cols=[3, 5, 6], status_col=8,
            freeze="D5", total_row_vals=total2,
            caption="Rule text verbatim from BRD v2.3 23; BR-043/BR-044 are project-rule extensions recorded in Runbook 26/28. Anchors are file-level pointers to the implementing mechanism; verification entries reference the suites in the Verification Index sheet and results in Heedfx_Verification_Evidence.md.")

# ---- Sheet 3: FR Coverage ---------------------------------------------------
ws3 = wb.create_sheet("FR Coverage")
fr_rows = []
for m, dom, span, tagged, anchors, note in FR_MODULES:
    fr_rows.append((m, dom, span, tagged, anchors, note, ""))
total3 = ["Total", "18 modules", "196 FRs", sum(x[3] for x in FR_MODULES), "", "", ""]
write_sheet(ws3, "SRS Functional Requirement coverage by module",
            ["Module", "Domain", "SRS FR span", "FRs explicitly tagged in code",
             "Primary implementation anchors", "Coverage note", ""],
            fr_rows, [9, 24, 16, 12, 42, 40, 2], wrap_cols=[3, 6, 7],
            freeze="C5", total_row_vals=total3,
            caption="'Tagged in code' = distinct FR-IDs literally referenced in source comments (108 of 196); untagged FRs are satisfied by the same routes/libraries listed and remain traceable through route handlers and tests.")

# ---- Sheet 4: Verification Index --------------------------------------------
ws4 = wb.create_sheet("Verification Index")
v_rows = [(s, sc, scope, res, ref) for s, sc, scope, res, ref in VERIFY_SUITES]
write_sheet(ws4, "Verification suite index - what proves what",
            ["Suite", "Script(s)", "Scope", "Key result", "Evidence ref"],
            v_rows, [26, 34, 44, 40, 12], wrap_cols=[3, 4, 5],
            freeze="C5",
            caption="All results recorded 2026-11-19 in download/Heedfx_Verification_Evidence.md; re-run any time with scripts/dev/verify-all.sh (boots the stack if needed).")

wb.properties.creator = "Z.ai"
wb.save(OUT)
print(f"saved: {OUT}")
print(f"BR rows: {n} | FR modules: {len(FR_MODULES)} (tagged total {sum(x[3] for x in FR_MODULES)}) | suites: {len(VERIFY_SUITES)}")
