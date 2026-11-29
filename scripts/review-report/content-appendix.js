// content-appendix.js — Appendices A, B, C
const { h1, h2, p, tableCaption, dataTable } = require("./helpers");

// ── Appendix A: BR traceability rows ──
const BR_ROWS = [
  ["BR-001", "Each customer has a unique account identifier", "FR-CUS-002", "AC-001", "\u2014"],
  ["BR-002", "A customer account may manage multiple services", "FR-CUS-009, FR-SVC-001", "AC-002", "\u2014"],
  ["BR-003", "Each service has an independent identifier", "FR-SVC-002", "AC-002", "\u2014"],
  ["BR-004", "Subscriptions are associated with a customer and service", "FR-SUB-001, FR-SUB-013", "AC-004", "\u2014"],
  ["BR-005", "Activation follows configured date and time", "FR-SUB-005, FR-SUB-006", "AC-005", "\u2014"],
  ["BR-006", "Future-dated subscriptions cannot activate early", "FR-SUB-006, FR-SUB-007", "AC-006", "Idempotent activation processor"],
  ["BR-007", "Wallet funding does not activate a subscription", "FR-WAL-010", "AC-008", "\u2014"],
  ["BR-008", "Wallet and data entitlements remain separate", "FR-WAL-011", "AC-009", "TAD 6.5 separation; UX 6.8"],
  ["BR-009", "Auto-renewal is optional per subscription", "FR-REN-001, FR-REN-002", "AC-010", "UX 6.9 explainer"],
  ["BR-010", "Renewal debits the full price or nothing", "FR-REN-006, FR-WAL-009", "AC-011", "\u2014"],
  ["BR-011", "Renewal is atomic and idempotent", "FR-REN-007, FR-REN-008", "AC-010, AC-011", "TAD 8.2 seven-step transaction"],
  ["BR-012", "Agents purchase wholesale inventory before resale", "FR-VCH-005, FR-VCH-006, FR-AGT-004", "AC-013", "Not commission-only (BRD 6.2)"],
  ["BR-013", "Voucher ownership is traceable", "FR-VCH-006, FR-VCH-012", "AC-014", "TAD inventory domain entities"],
  ["BR-014", "Voucher sale and redemption are distinct", "FR-VCH-009", "AC-016", "UX 5.6 separates sale from redemption"],
  ["BR-015", "A voucher cannot be redeemed twice", "FR-VCH-010", "AC-017", "Unpredictable codes (SRS 9)"],
  ["BR-016", "Agent access is restricted to authorised records", "FR-AGT-005, FR-AGT-006", "AC-014", "\u2014"],
  ["BR-017", "Promotional entitlements separate from paid balances", "FR-PRO-009", "AC-019", "TAD 6.5, 13"],
  ["BR-018", "Promotional access follows eligibility and validity", "FR-PRO-002, FR-PRO-005", "AC-018, AC-020", "\u2014"],
  ["BR-019", "Promotional benefits non-cashable and non-transferable", "FR-PRO-010", "AC-019", "\u2014"],
  ["BR-020", "RADIUS events processed with duplicate/ordering protection", "FR-RAD-008, FR-RAD-009", "AC-023", "TAD 10.5 reliability list"],
  ["BR-021", "Initial Interim-Update recommendation is 300 seconds", "FR-RAD-007", "AC-022", "Consistent with TAD 10.4"],
  ["BR-022", "Start and Stop events processed promptly", "FR-RAD-004, FR-RAD-006", "AC-022", "\u2014"],
  ["BR-023", "Strict quota enforcement beyond periodic accounting", "FR-RAD-014", "AC-024", "TAD 10.6 NAS-side mechanisms"],
  ["BR-024", "Gateway/NAS performs network enforcement", "FR-GW-003, FR-GW-005", "AC-028", "TAD 11 adapter operations"],
  ["BR-025", "Gateway-specific logic isolated behind adapters", "FR-GW-001, FR-GW-002, FR-GW-008", "AC-028", "TAD 11.3 capability registry"],
  ["BR-026", "FUP is configurable per applicable product", "FR-FUP-001, FR-FUP-002", "AC-025", "\u2014"],
  ["BR-027", "FUP thresholds and periods are configurable", "FR-FUP-004, FR-FUP-005", "AC-026", "\u2014"],
  ["BR-028", "FUP supports download, upload or combined measurement", "FR-FUP-003", "AC-027", "FR-USG-004 aggregation"],
  ["BR-029", "Post-FUP actions are configurable", "FR-FUP-006", "AC-028", "Reduced speed default (BRD 26)"],
  ["BR-030", "FUP terms must be disclosed before purchase", "FR-FUP-020", "AC-029", "UX 6.6 disclosure in purchase flow"],
  ["BR-031", "Unlimited plans must not have undisclosed fixed caps", "FR-FUP-020, FR-PRD-007", "AC-029", "Consumer-protection stance (BRD 22)"],
  ["BR-032", "Reduced speed is the recommended default post-FUP action", "FR-FUP-006 (configured value)", "AC-028", "BRD 26 recommendation, not yet approved"],
  ["BR-033", "FUP is normally per service or subscription", "FR-FUP-016", "AC-032", "\u2014"],
  ["BR-034", "Shared FUP applies only when explicitly configured", "FR-FUP-017", "AC-032", "\u2014"],
  ["BR-035", "Promotional FUP treatment is configurable", "FR-FUP-015", "AC-031", "\u2014"],
  ["BR-036", "FUP notifications at 50/75/90/100 percent", "FR-FUP-011", "AC-030", "UX policy editor notification section"],
  ["BR-037", "FUP enforcement failures logged and reconciled", "FR-FUP-013, FR-FUP-014, FR-GW-006, FR-GW-007", "AC-033", "\u2014"],
  ["BR-038", "FUP and congestion management are distinct", "FR-FUP-018", "AC-028", "TAD 12.7 keeps QoS outside the platform"],
  ["BR-039", "Financial transactions are auditable", "FR-WAL-003, FR-WAL-012, SRS 12", "AC-035", "Append-only ledger (TAD 6.3)"],
  ["BR-040", "Privileged actions permission-controlled and audited", "FR-IAM-009, FR-IAM-010, SRS 12", "AC-034", "\u2014"],
  ["BR-041", "Customer data accessible only to authorised users", "FR-IAM-007, FR-CUS-010, SRS 9", "AC-034", "\u2014"],
  ["BR-042", "Advertising must not compromise privacy or security", "FR-ADV-005", "\u2014 (none)", "Coverage gap: no acceptance criterion verifies this rule"],
];

// ── Appendix B: AC coverage rows ──
const AC_ROWS = [
  ["AC-001", "Administrators can manage customers", "FR-CUS-001..003; UX 4.4", "Covered"],
  ["AC-002", "Customers can manage multiple services", "FR-CUS-009, FR-SVC-001/002", "Covered"],
  ["AC-003", "Administrators can configure products", "FR-PRD-001..010; UX 4.7", "Covered"],
  ["AC-004", "Customers can purchase subscriptions", "FR-SUB-001/002; UX 6.6", "Covered"],
  ["AC-005", "Customers can schedule future activation", "FR-SUB-004/005; UX 6.7", "Covered"],
  ["AC-006", "Scheduled subscriptions do not activate early", "FR-SUB-006/007", "Covered"],
  ["AC-007", "Customers can fund wallets", "FR-WAL-004; UX 6.8", "Covered"],
  ["AC-008", "Wallet funding does not auto-activate subscriptions", "FR-WAL-010", "Covered"],
  ["AC-009", "Wallet funds can purchase eligible subscriptions", "FR-SUB-001, FR-WAL-007/008", "Covered"],
  ["AC-010", "Auto-renewal configurable per subscription", "FR-REN-001/002; UX 6.9", "Covered"],
  ["AC-011", "Insufficient funds cause no partial renewal debit", "FR-REN-006, FR-WAL-009", "Covered"],
  ["AC-012", "Duplicate payment callbacks do not duplicate credits", "FR-WAL-006, FR-PAY-004", "Covered"],
  ["AC-013", "Agents can purchase wholesale inventory", "FR-VCH-005; TAD 8.4", "Covered"],
  ["AC-014", "Inventory is assigned to the correct agent", "FR-VCH-006/007", "Covered"],
  ["AC-015", "Wholesale cost and sales information are recorded", "FR-VCH-008/009, FR-VCH-013", "Covered"],
  ["AC-016", "Voucher sale and redemption are separate", "FR-VCH-009", "Covered"],
  ["AC-017", "Duplicate voucher redemption is prevented", "FR-VCH-010", "Covered"],
  ["AC-018", "Administrators can configure promotions", "FR-PRO-001..008; UX 4.11", "Covered"],
  ["AC-019", "Promotional benefits separate from paid balances", "FR-PRO-009/010", "Covered"],
  ["AC-020", "Free access follows authentication and network policies", "FR-PRO-013, FR-RAD-002/003", "Covered"],
  ["AC-021", "FreeRADIUS authenticates eligible subscribers", "FR-RAD-001/002", "Covered"],
  ["AC-022", "Start, Interim and Stop events are processed", "FR-RAD-004..006", "Covered"],
  ["AC-023", "Duplicate accounting does not double-count usage", "FR-RAD-008/009, FR-USG-006", "Covered"],
  ["AC-024", "Delayed or missing accounting is reconciled", "FR-RAD-010", "Covered"],
  ["AC-025", "Administrators can configure FUP", "FR-FUP-001; UX 4.12", "Covered"],
  ["AC-026", "FUP thresholds are configurable per product", "FR-FUP-002/005", "Covered"],
  ["AC-027", "Download, upload or combined usage is measurable", "FR-FUP-003, FR-USG-004", "Covered"],
  ["AC-028", "Supported gateways enforce post-FUP policy", "FR-GW-003/005, FR-FUP-012/013", "Covered"],
  ["AC-029", "Customers can view FUP status", "FR-FUP-019; UX 6.11", "Covered"],
  ["AC-030", "Customers receive configured FUP notifications", "FR-FUP-011, FR-NTF-001", "Covered"],
  ["AC-031", "Promotional usage follows configured FUP treatment", "FR-FUP-015", "Covered"],
  ["AC-032", "FUP independently calculated per subscription unless shared", "FR-FUP-016/017", "Covered"],
  ["AC-033", "Enforcement failures are logged", "FR-FUP-013/014, FR-GW-006/007", "Covered"],
  ["AC-034", "Privileged changes are audited", "FR-IAM-009, FR-IAM-010; SRS 12", "Covered"],
  ["AC-035", "Finance can reconcile transactions", "FR-WAL-015, FR-PAY-007; TAD 8.5", "Covered"],
  ["AC-036", "Management can access operational and financial reports", "FR-USG-008; UX 4.15", "Partially \u2014 reporting module gap (F-02)"],
];

// ── Appendix C: decisions register rows ──
const DEC_ROWS = [
  ["1", "Agent wholesale purchase funding methods", "A \u2014 Agent model", "Stage 3", "Agent prepaid balance on append-only ledger; no credit terms in v1"],
  ["2", "Agent retail pricing controls", "A \u2014 Agent model", "Stage 3", "Admin-set minimum/maximum retail bounds per product, enforced server-side"],
  ["3", "Unsold voucher return rules", "A/B \u2014 Agent model", "Stage 3", "No returns in v1; unsold stock expires per validity rule; revisit on agent-churn evidence"],
  ["4", "Voucher validity commencement", "B \u2014 Voucher economics", "Stage 3", "Dual date: inventory sell-by expiry plus service validity starting at redemption"],
  ["5", "Customer wallet refundability", "C \u2014 Money movement", "Stage 2", "Refund to original payment rail where supported, else wallet credit; finance approval threshold; no bank cash-out"],
  ["6", "Scheduled purchase cancellation rules", "C \u2014 Money movement", "Stage 2", "Cancel while Scheduled/Pending Payment; full wallet reversal or voided payment intent"],
  ["7", "Multiple active subscriptions per service", "D \u2014 Subscription semantics", "Stage 2", "One active subscription per service; later purchases queue as Scheduled (resolves F-03)"],
  ["8", "Residential billing: calendar vs duration", "D \u2014 Subscription semantics", "Stage 2/4", "Duration-based v1; calendar-month as later product-approval option"],
  ["9", "Customer verification requirements", "E \u2014 Identity", "Stage 4", "Phone OTP plus optional email in v1; defer NIN until a written regulatory requirement exists"],
  ["10", "Advertising pricing and approval model", "F \u2014 Growth", "Stage 8", "Defer; data structures already reserved and isolated"],
  ["11", "Referral programme", "F \u2014 Growth", "\u2014", "Defer; implement later as promotions so benefits stay non-cashable (BR-019)"],
  ["12", "Service roaming between locations", "F \u2014 Growth", "\u2014", "Defer; bind services to locations; revisit when a second hub goes live"],
  ["13", "RADIUS accounting frequency", "G \u2014 Operations", "Stage 7", "Keep 300 s; re-decide only after Stage 7 load testing (BR-021)"],
  ["14", "Support hours and escalation model", "G \u2014 Operations", "\u2014", "Published business hours plus 24/7 on-call for total outages; two-tier priority matrix"],
  ["15", "Renewal retry schedule", "G \u2014 Operations", "Stage 2", "Attempts at 72 h and 24 h pre-expiry and at expiry; configurable per FR-REN-010"],
  ["16", "Renewal grace period", "G \u2014 Operations", "Stage 2", "48-hour restricted-service grace before suspension; reduced-speed state for unlimited plans"],
  ["17", "Promotional approval thresholds", "H \u2014 Promotions", "Stage 6", "Approval required above 100 recipients or finance-set notional value (FR-PRO-008)"],
  ["18", "FUP applicability by product", "I \u2014 FUP parameters", "Stage 6", "Adopt BRD section 26 baseline; assign per product via policy versions"],
  ["19", "FUP thresholds", "I \u2014 FUP parameters", "Stage 6", "Interim: 500 GB Standard / 1 TB Premium (illustrative); validate against Starlink capacity"],
  ["20", "FUP measurement method", "I \u2014 FUP parameters", "Stage 6", "Download/upload/combined configurable per product (FR-FUP-003)"],
  ["21", "FUP measurement period", "I \u2014 FUP parameters", "Stage 6", "Monthly default (BRD 26); subscription-cycle for non-calendar products"],
  ["22", "Post-FUP speeds", "I \u2014 FUP parameters", "Stage 6", "Interim: 2/1 Mbps on Residential Standard, 5/2 Mbps on Premium (illustrative)"],
  ["23", "Post-FUP action", "I \u2014 FUP parameters", "Stage 6", "Reduced speed default for unlimited plans; suspension reserved for abuse cases"],
  ["24", "Promotional data treatment under FUP", "I \u2014 FUP parameters", "Stage 6", "Explicit per-product configuration, disclosed at purchase (FR-FUP-015, BR-030)"],
  ["25", "Residential vs hotspot FUP differences", "I \u2014 FUP parameters", "Stage 6", "Separate policy sets per service category; hotspot policies time/data-bound"],
  ["26", "Network congestion-management rules", "I \u2014 FUP parameters", "Stage 6", "Kept outside the platform (BR-038); QoS on network devices; document in network runbook"],
  ["27", "FUP exception approval", "I \u2014 FUP parameters", "Stage 6", "Network-administrator approval with expiry and full audit (TAD 12.6 fields)"],
];

function build() {
  const c = [];

  // ── Appendix A ──
  c.push(h1("Appendix A: Business Rules Traceability Matrix"));
  c.push(p("Each of the 42 BRD business rules is mapped to the SRS functional requirements that implement it and to the acceptance criterion that verifies it. The final column records notable architectural or UX evidence. One coverage gap was identified: **BR-042** (advertising must not compromise privacy or network security) has no acceptance criterion in the BRD's list; a new criterion should be added at the next revision, for example \"Advertiser access cannot reach subscriber credentials or wallet records\".", { keepNext: true }));
  c.push(tableCaption("Business rules BR-001 to BR-042 traced to SRS and acceptance criteria"));
  c.push(dataTable(
    ["Rule", "Business rule (abridged)", "SRS coverage", "Linked AC", "Evidence note"],
    BR_ROWS,
    [9, 34, 22, 12, 23],
    { fontSize: 16, headerFontSize: 18 }
  ));

  // ── Appendix B ──
  c.push(h1("Appendix B: Acceptance Criteria Coverage Map"));
  c.push(p("All 36 BRD acceptance criteria were traced to verifying requirements. **35 of 36 are fully covered** by existing SRS requirements and UX flows; AC-036 (management reporting access) is only partially covered because the SRS specifies usage reporting but no broader reporting module (finding F-02). No acceptance criterion is orphaned \u2014 every one traces to at least one requirement, which is a strong result for a draft document set.", { keepNext: true }));
  c.push(tableCaption("Acceptance criteria AC-001 to AC-036 coverage status"));
  c.push(dataTable(
    ["AC", "Criterion (abridged)", "Verified by", "Status"],
    AC_ROWS,
    [9, 40, 37, 14],
    { fontSize: 16, headerFontSize: 18 }
  ));

  // ── Appendix C ──
  c.push(h1("Appendix C: Consolidated Open Decisions Register"));
  c.push(p("The single register consolidating the BRD's 27 outstanding business decisions with the theme, the implementation stage each decision gates, and the recommended resolution developed in Chapter 7. Decisions 1-8 (themes A-D) and 17-27 (themes H-I) should be resolved in the decision sprint; 9 and 13-16 can be decided in the same sitting or during Stages 4-7; 10-12 are deliberate deferrals and should be recorded with review triggers rather than deadlines.", { keepNext: true }));
  c.push(tableCaption("Open decisions register with recommended resolutions"));
  c.push(dataTable(
    ["#", "Decision", "Theme", "Gates", "Recommended resolution"],
    DEC_ROWS,
    [5, 26, 15, 10, 44],
    { fontSize: 16, headerFontSize: 18 }
  ));
  c.push(p("Register maintenance rule: when a decision is approved, it moves to the relevant parameter store (product configuration, FUP policy, system settings) and the register entry is annotated with the approval reference and date; when a decision is rejected, the register records the rejected option and rationale so it is not silently re-raised. The register should live beside the traceability matrix in the project repository and be reviewed at every stage boundary.", { after: 120 }));

  return c;
}

module.exports = { build };
