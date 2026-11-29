// content-mid.js — Chapters 4-5
const path = require("path");
const { h1, h2, h3, p, bullet, tableCaption, dataTable, callout, figure } = require("./helpers");

const FR_CHART = path.join(__dirname, "fr_distribution.png");

function build() {
  const c = [];

  // ─────────────────────────────────────────────────────────────
  // 4. Document-by-Document Assessment
  // ─────────────────────────────────────────────────────────────
  c.push(h1("4. Document-by-Document Assessment"));
  c.push(p("This chapter assesses each document on its own terms — what it does well and where it falls short — before Chapter 5 examines the set as a whole. The assessments are relative to each document's declared status: the BRD is an approved baseline and is held to a stricter standard than the three documents that are still drafts awaiting validation."));

  c.push(h2("4.1 BRD v2.3 — Business Requirements Document"));
  c.push(p("**Strengths.** The BRD is an unusually strong business baseline. Its 42 business rules and 36 acceptance criteria are explicit and testable in business language, which makes scope disputes arguable by reference rather than by memory. The section of 27 outstanding business decisions is honest and complete — most requirement sets hide these inside footnotes, whereas here they are a managed backlog with an owner. The recommended initial FUP defaults (monthly measurement, per-subscription counters, reduced speed as the unlimited-plan default, notifications at 50/75/90/100%) with clearly labelled illustrative thresholds give the business a concrete starting point without pretending the values are approved. The regulatory section correctly names the Nigerian obligations that matter — NCC authorisation, Starlink commercial and resale terms, the Nigeria Data Protection Act 2023 and NDPC requirements, payment obligations, consumer protection and advertising consent — and business rule BR-031 (unlimited plans must not have undisclosed fixed caps) is exactly the consumer-protection stance a Nigerian ISP needs."));
  c.push(p("**Weaknesses.** Three items reduce the BRD's usefulness as a baseline. First, section 18 promises management reporting across seventeen domains (customers, revenue, churn, agents, inventory, payments, wallet balances, sessions, authentication failures, accounting, usage, FUP, promotions, support, reconciliation and more) without any prioritisation or definition, which Chapter 5 shows is not carried into the SRS. Second, the phase list in section 21 places advertising (phase 7) before production hardening and scale (phase 8), while the TAD sensibly reverses this; the BRD should be corrected to match. Third, the acceptance criteria are not mapped to the business rules they verify, so a reader cannot see coverage without performing the mapping manually — Appendix B of this report does exactly that and finds the mapping essentially complete, with one notable exception (BR-042 on advertising privacy has no acceptance criterion)."));

  c.push(h2("4.2 SRS v1.0 — Software Requirements Specification"));
  c.push(p("**Strengths.** The SRS converts the business baseline into 196 verifiable functional requirements across 18 modules, each individually identified (FR-IAM-001, FR-WAL-006, FR-RAD-014, and so on). Its lifecycle chapters are the best part of the document: subscription (8 states), voucher (10 states), payment (7 states) and FUP (8 states) state machines are enumerated with the rule that transitions must be validated by the owning service, and the voucher rule that a voucher cannot simultaneously be centrally available and agent-owned removes a classic inventory-corruption bug class. The security chapter is blunt in the right way — hiding a screen or button is not sufficient authorisation; every protected operation is authorised server-side. The verification chapter defines 14 test categories, including wallet concurrency, voucher inventory concurrency, accounting reconciliation and FUP boundary testing, which are precisely the hard cases."));
  c.push(p("**Weaknesses.** Four gaps matter. First, there is **no reporting module**: usage reporting exists (FR-USG-001 to FR-USG-008) but the management-report estate promised by BRD section 18 has no functional requirements at all. Second, there is **no traceability column**: the SRS never ties its requirements back to BRD rule identifiers, even though its own chapter 14 obliges the delivery team to maintain that matrix — meaning the obligation exists on paper with no starting artefact. Third, external interface requirements stop at the boundary name; there are no request/response schemas, error codes or pagination conventions (the TAD also defers these), so API contracts remain entirely future work. Fourth, the open-requirements list in section 15 diverges from the BRD's 27-item list — it omits the referral programme, promotional approval thresholds and congestion-management rules — creating a register-drift risk if two teams track different lists. Figure 1 shows the distribution of the 196 requirements across modules, which is useful for effort estimation: FUP (20), subscriptions (18), wallet (15) and vouchers (14) are the four heaviest modules.", { keepNext: true }));
  if (require("fs").existsSync(FR_CHART)) {
    c.push(...figure(FR_CHART, "Functional requirements per SRS module (196 total, verified programmatically)", 580));
  }

  c.push(h2("4.3 TAD v1.0 — Technical Architecture Document"));
  c.push(p("**Strengths.** The TAD is the most mature document in the set and reads like it was written by someone who has operated ISP systems before. Its eleven architecture principles include business system of record, gateway-enforced policy, financial integrity and operational simplicity — and the body actually implements them: the modular monolith defines 19 modules with the explicit rule that no module may bypass another's business rules by writing its tables; the gateway adapter layer defines eight common operations plus a **capability registry** requiring per-device validation before any enforcement function is offered as available; and financial operations are specified as seven-step database transactions with the instruction that gateway provisioning must never run as an unbounded external call inside a transaction — a transactional outbox or equivalent is prescribed instead. The accounting reliability section (duplicate detection, event ordering, counter rollover, missing-Stop reconciliation, dead-letter handling) and the explicit statement that periodic accounting is insufficient for strict quota enforcement show correct understanding of RADIUS realities. The risk table in section 22 is honest, and the technical definition of done in section 24 (thirteen items including audit coverage, security review and acceptance evidence) is stronger than most delivery organisations enforce."));
  c.push(p("**Weaknesses.** Two technical gaps deserve attention before Stage 5. First, the **FreeRADIUS-to-core data path is never committed**: the documents speak of a controlled data or API integration boundary and an approved integration mechanism, but the concrete mechanism — FreeRADIUS writing accounting to PostgreSQL via its SQL module, a REST/queue bridge, or log shipping — is not selected, and the entire accounting-reliability design depends on that choice. Second, the network architecture section describes Starlink upstream and remote hubs but does not address **CGNAT**: Starlink connections are typically behind carrier-grade NAT, so remotely managing hotspot gateways and delivering CoA/Disconnect packets to NAS devices behind them requires an overlay (VPN/WireGuard) or public-IP arrangement that the documents do not plan for. Beyond these, the single-server deployment is correctly self-flagged as not high-availability, and fifteen architecture decisions are explicitly deferred to detailed design — an honest list, provided it is actually worked."));

  c.push(h2("4.4 UX v1.0 — UI/UX Specification"));
  c.push(p("**Strengths.** The UX specification covers all three applications at useful depth: role-aware admin navigation with seventeen sidebar entries, five role-dashboards (management, finance, network, marketing) whose cards link to filtered detail pages, an eight-step admin subscription-creation workflow that mirrors the SRS purchase flow, an eleven-section FUP policy editor, and complete customer-mobile journeys including the auto-renewal explainer (renewal amount, date, funding source, what happens when funds are insufficient). Its interaction rules are genuinely good discipline: explicit confirmation for ten categories of high-impact action, a status-colour table where colour must never be the only channel (text labels and icons required), a prohibition on exposing stack traces or infrastructure details in errors, and the statement that delayed accounting data must not be presented as real-time."));
  c.push(p("**Weaknesses.** The gaps are smaller than in the other documents but real. The admin sidebar lists **Advertising** and **Settings**, yet no screen specifications exist for either — acceptable for the later-phase advertising module, but Settings needs at least a placeholder definition (settings are day-one operational surface: notification providers, retry values, approval limits). The customer scheduling screen (section 6.7) does not explicitly require the timezone display that the admin scheduling screen (section 4.6) mandates, despite the TAD's UTC-storage/Africa/Lagos-display rule. And the document's own ten open design decisions (brand tokens, logo assets, registration journey, notification preferences, FUP disclosure wording) block high-fidelity design work until the business supplies brand assets — a dependency worth scheduling early because it has no technical workaround.", { after: 200 }));

  // ─────────────────────────────────────────────────────────────
  // 5. Cross-Document Consistency Findings
  // ─────────────────────────────────────────────────────────────
  c.push(h1("5. Cross-Document Consistency Findings"));

  c.push(h2("5.1 Where the Document Set Aligns Well"));
  c.push(p("Before registering findings, it is worth recording what the cross-checking validated, because the alignment is substantially better than typical for a document set at this stage. The following chains were traced end-to-end and hold together at every layer:"));
  c.push(bullet("**Separation of wallet and data balances**: BRD section 9 and BR-008 → FR-WAL-010/011 → TAD section 6.5 (seven distinct value types) → UX sections 6.8/6.12 (wallet versus data and versus promotional balances visually distinguished)."));
  c.push(bullet("**Interim-Update interval of 300 seconds**: BR-021 → FR-RAD-007 → TAD section 10.4 — stated identically in all three, including the configurable-after-load-testing caveat."));
  c.push(bullet("**FUP notification thresholds**: BR-036 (50/75/90/100%) → FR-FUP-011 → UX FUP policy editor section 7 (notification thresholds)."));
  c.push(bullet("**Voucher lifecycle**: BRD section 11 state list → SRS section 6.2 (identical ten states plus the ownership-exclusivity rule) → TAD inventory domain entities (VoucherBatch, Voucher, AgentInventory, VoucherSale, VoucherRedemption) → UX sections 4.10/5.5 (separate central/agent/sold/redeemed views)."));
  c.push(bullet("**Gateway enforcement principle**: BR-024/BR-025 → FR-GW-001 to FR-GW-008 → TAD sections 10.6/11 (adapters, capability registry) → UX section 4.13 (enforcement errors surfaced in the network module)."));
  c.push(bullet("**Document hierarchy and status**: parent identifiers and versions are correctly cited in all three child documents; role lists in the BRD (11 roles) and SRS (12 user classes including future advertisers) agree."));
  c.push(p("This level of coherence means the findings below are refinements, not structural repairs.", { after: 160 }));

  c.push(h2("5.2 Findings Register"));
  c.push(p("Fourteen findings were registered, numbered F-01 to F-14. Severity uses the scale defined in section 2.2. Each finding names its evidence location so the owner can verify it in seconds.", { keepNext: true }));
  c.push(tableCaption("Cross-document findings register"));
  c.push(dataTable(
    ["ID", "Sev.", "Area", "Finding"],
    [
      ["F-01", "Low", "Phasing", "BRD section 21 orders phases as advertising (7) then production hardening (8); TAD section 23 orders Stage 7 as production hardening and Stage 8 as advanced commercial (advertising). The TAD order is safer. Amend the BRD phase list."],
      ["F-02", "Med", "Reporting", "BRD section 18 demands management reports across ~17 domains; the SRS specifies only usage reporting (FR-USG-001..008). No reporting module exists. Add an SRS reporting module with a report catalogue before Stage 2 estimation."],
      ["F-03", "High", "Subscription", "Whether one service may hold several concurrent active subscriptions is an open decision (BRD #7), while FR-SVC-004 says multiple historical subscriptions, FR-SUB-013 says multiple subscriptions per account, and the TAD 6.4 model tree shows Service A holding Subscriptions 1 and 2 without stating concurrency. Authentication authorisation (TAD 10.3) must pick an entitlement when subscriptions overlap; FUP counter binding and renewal scheduling depend on the same answer. Resolve before Stage 2."],
      ["F-04", "Med", "Finance", "Wallets are NGN-only (BRD section 9, FR-WAL-001) but product configuration includes a currency field (FR-PRD-004). If a product is priced in a non-NGN currency, conversion and wallet debit rules are undefined. Declare NGN-only for v1 or define FX handling."],
      ["F-05", "Med", "AAA", "The FreeRADIUS-to-core data path (SQL module, REST/queue bridge, log shipping) is never selected; SRS 8.2 and TAD 10.1 defer to an approved mechanism. Accounting reliability requirements (FR-RAD-008..014) depend on this choice. Decide during Stage 1 detailed design and add it to the TAD validation list."],
      ["F-06", "Low", "Governance", "Open-items registers diverge: BRD lists 27 decisions; SRS section 15 lists 15 bullets and omits the referral programme, promotional approval thresholds and congestion-management rules; the TAD adds 15 architecture validations. Maintain one consolidated register (Appendix C provides it)."],
      ["F-07", "Low", "UX scope", "Admin sidebar lists Advertising and Settings, but the UX document defines no screens for either. Mark Advertising as Phase 8 / out of design scope and add a minimal Settings screen specification."],
      ["F-08", "Med", "NFR", "Performance, availability, RPO/RTO targets are placeholders in all documents (BRD 19, SRS 10, TAD 19-20). Deliberate, but each is a launch gate. Set provisional numeric targets now (see 6.3) and validate them in Stage 7 load testing."],
      ["F-09", "Med", "Traceability", "The SRS obliges a BRD-to-acceptance traceability matrix (section 14) but none exists in any document. Appendix A/B provide the BR-FR-AC layer; a living RTM to test-case level must be a Stage 1 deliverable."],
      ["F-10", "Low", "Compliance", "Customer verification requirements are open (BRD #9) and no NIN/BVN consideration is documented despite the NDPA/NCC context. Record an explicit v1 policy (recommendation in 7.2) even if it is phone OTP plus email."],
      ["F-11", "Med", "Agent finance", "Agent purchase validates available funding or approved payment, but the funding object (agent wallet, credit line, transfer reference) is undefined pending BRD #1. Recommend an agent prepaid balance on the same append-only ledger pattern (see 7.2)."],
      ["F-12", "Med", "Vouchers", "Voucher validity commencement is open (BRD #4) and both interpretations fit the voucher state machine. Recommend the dual-date model (inventory sell-by expiry plus service validity from redemption) and disclose it on the voucher (see 7.2)."],
      ["F-13", "Low", "Refunds", "FR-WAL-013 and FR-PAY-008 require approved refunds, but the refund destination (provider reversal versus wallet credit) is unstated. Decide the rails during payment provider selection."],
      ["F-14", "Low", "UX", "The admin scheduling screen must display the timezone (UX 4.6) but the customer scheduling screen (UX 6.7) does not state it, despite the TAD 9.2 UTC/Africa-Lagos rule. Add the requirement to the customer confirmation screen."],
    ],
    [8, 11, 13, 68],
    { fontSize: 18, headerFontSize: 19 }
  ));
  c.push(p("Of the fourteen findings, F-03 is the only one capable of producing wrong system behaviour if built as currently understood, which is why it is the sole high-severity item. F-02, F-04, F-05, F-08, F-09 and F-11 are medium because each blocks or degrades a specific build stage rather than the platform as a whole. The remaining seven are low-severity corrections that should ride along with the next document revision.", { after: 160 }));

  c.push(h2("5.3 The Three Findings That Matter Most"));
  c.push(h3("F-03 — Concurrent subscriptions per service must be resolved before data modelling"));
  c.push(p("The ambiguity is real, not pedantic. The TAD's relationship tree shows Service A holding Subscription 1 and Subscription 2, which reads as concurrent; the SRS carefully says a service supports multiple **historical** subscriptions; and the BRD defers the question to decision #7. Three behaviours hang on the answer. Authentication authorisation must resolve which entitlement governs a session when two subscriptions overlap in time. FUP counters are per subscription, so overlapping subscriptions mean either competing counters or an explicit aggregation rule. Auto-renewal scheduling must decide whether a queued next-period subscription blocks a second purchase. The recommended resolution, detailed in section 7.2 (decision D-07), is to permit exactly **one active subscription per service at any time**, allow additional purchases as Scheduled (future-dated) subscriptions that queue behind the active one, and enforce the rule at purchase time with a clear customer-facing message. This preserves the flexible multi-subscription account model while keeping authorisation, FUP and renewal deterministic."));
  c.push(h3("F-02 — Reporting is promised at business level and unspecified at system level"));
  c.push(p("The BRD's reporting ambition spans customers, services, subscriptions, revenue, churn, agents, voucher inventory, payments, wallet balances, network sessions, authentication failures, accounting, usage, FUP, promotions, support and reconciliation. The SRS contains no module that produces these reports, and the UX document specifies only a generic Reports screen with filters and export. The consequence of leaving this open is predictable: reporting will be built opportunistically at the end of each sprint, and reconciliation-critical reports (financial, accounting) will arrive last. The fix is cheap now and expensive later: add an SRS reporting module that enumerates the report catalogue with owner role, refresh cadence and data source per report, and split it into a day-one set (financial transactions, wallet balances, voucher inventory, renewal success, authentication failures) and a post-launch set (churn, campaign performance, advanced usage analytics)."));
  c.push(h3("F-05 — The FreeRADIUS data path is the AAA design's missing foundation stone"));
  c.push(p("Everything in the accounting-reliability requirement set — idempotent processing, duplicate detection, out-of-order tolerance, missing-Stop reconciliation, dead-letter handling — presumes a concrete ingestion pipeline, but no document selects one. The three viable patterns are: FreeRADIUS rlm_sql writing directly to PostgreSQL tables the core platform owns conceptually but reads transactionally; a small bridge service consuming FreeRADIUS detail files or syslog and publishing to Redis/Celery; or a REST module posting events to the core API. Each has different implications for exactly-once deduplication keys, queue backpressure and NAS-restart recovery. The TAD's own transactional-outbox principle suggests the platform team already thinks in these terms; the decision merely needs to be made, tested against the selected NAS in the Stage 5 laboratory, and written into the TAD as amendment. Until then, any accounting-ingestion estimate is guesswork.", { after: 200 }));

  c.push(h2("5.4 Module-Level Coverage Map"));
  c.push(p("The table below maps every SRS functional module to its TAD architecture counterpart, its UX screen coverage and its verified requirement count. Two TAD modules (Reporting, Audit) and two UX areas (Settings, Advertising screens) have no SRS module behind them — the reporting gap is finding F-02, the audit module is covered by SRS chapter 12 requirements rather than numbered FRs, and the UX-only areas correspond to finding F-07.", { keepNext: true }));
  c.push(tableCaption("SRS modules mapped to TAD design and UX coverage"));
  c.push(dataTable(
    ["SRS module (FR count)", "TAD counterpart", "UX coverage"],
    [
      ["Identity & Access Management (10)", "Identity module", "Admin layout, permission-based navigation"],
      ["Customer Management (10)", "Customers module", "Customer list / detail / creation screens"],
      ["Service Management (8)", "Services module", "Service list / detail screens"],
      ["Product Catalogue (10)", "Products module", "Product list / editor screens"],
      ["Subscription Management (18)", "Subscriptions module", "Subscription list / detail / 8-step creation"],
      ["Wallet Management (15)", "Wallet module", "Wallet list / detail, financial transactions"],
      ["Automatic Renewal (13)", "Subscriptions + Celery jobs", "Auto-renewal explainer (customer app 6.9)"],
      ["Payment Integration (8)", "Payments module + payment adapter", "Payments and transactions views"],
      ["Agent Management (8)", "Agents module", "Agent list / detail (admin), agent app screens"],
      ["Wholesale Voucher Inventory (14)", "Inventory module", "Voucher inventory views, agent purchase flow"],
      ["Promotions (13)", "Promotions module", "Promotion list / editor (admin), customer view"],
      ["FUP Management (20)", "FUP module + FUP engine", "FUP policy list / editor / monitoring, customer FUP status"],
      ["FreeRADIUS & Accounting (14)", "AAA module", "Network & AAA screens, session detail"],
      ["Gateway Integration (8)", "Network module + adapters", "NAS / gateway inventory and health"],
      ["Usage & Reporting (8)", "Usage module", "Usage screens (customer 6.10), admin reports (generic)"],
      ["Notifications (7)", "Notifications module", "Notification surfaces in all three apps"],
      ["Customer Support (7)", "Support module", "Support screens (admin 4.14, customer 6.14)"],
      ["Advertising (5)", "Advertising module", "No screens defined (F-07); sidebar entry only"],
      ["\u2014 (no SRS module)", "Reporting module", "Reports screen with filters (4.15) \u2014 F-02"],
      ["\u2014 (no SRS module)", "Audit module (chapter 12 requirements)", "Audit logs screen (read-only, filtered)"],
      ["\u2014 (no SRS module)", "\u2014", "Settings \u2014 no screen defined (F-07)"],
    ],
    [34, 33, 33],
    { fontSize: 18, headerFontSize: 19 }
  ));
  c.push(p("The map confirms that the SRS is the completeness reference for backend behaviour, while the UX document is ahead of the SRS in two places (generic reports screen, settings) and behind it in one (advertising). This is normal for parallel drafting, and the module map should be folded into the traceability matrix so the gaps cannot be forgotten.", { after: 200 }));

  return c;
}

module.exports = { build };
