// content-readiness.js — Chapters 8-9
const { h1, h2, h3, p, bullet, numItem, tableCaption, dataTable, callout } = require("./helpers");

function build() {
  const c = [];

  // ─────────────────────────────────────────────────────────────
  // 8. Build Readiness Assessment
  // ─────────────────────────────────────────────────────────────
  c.push(h1("8. Build Readiness Assessment"));

  c.push(h2("8.1 Stage-by-Stage Readiness Scorecard"));
  c.push(p("The eight implementation stages defined identically in the BRD (section 21, as amended by finding F-01) and the TAD (section 23) are scored below against three statuses: **Ready** — no blockers, work can be scheduled; **Ready with conditions** — most work can proceed, named items must land during the stage; **Gated** — a named prerequisite must complete before the stage starts. The scorecard assumes the decision sprint in Chapter 7 runs first.", { keepNext: true }));
  c.push(tableCaption("Build readiness by implementation stage"));
  c.push(dataTable(
    ["Stage", "Status", "Gating conditions and notes"],
    [
      ["1. Engineering foundation", "Ready", "Repository, modular-monolith skeleton, RBAC, API standards, Docker environment, CI/CD, logging and audit. Start now. Add: create the traceability matrix (F-09) and decide the FreeRADIUS data path (F-05)."],
      ["2. Core business domains", "Ready with conditions", "Customers, accounts, services, products, subscriptions, wallet, payments, financial ledger. Conditions: decisions C (5-6) and D (7-8) resolved first; payment provider selection needed before the payments module completes; add the reporting module catalogue (F-02) to this stage's design."],
      ["3. Agent commercial operations", "Gated", "Agent management, wholesale pricing, voucher generation, inventories, purchase/sale/redemption, agent reporting. Gate: theme A and B decisions (1-4). Everything else is specified enough to build the day after approval."],
      ["4. Customer application", "Ready with conditions", "Registration, multi-service management, purchase, wallet funding, scheduling, auto-renewal, usage, support. Conditions: residential billing model (decision 8) and v1 verification policy (decision 9); brand tokens and registration copy from the UX open-decision list for high-fidelity UI."],
      ["5. AAA and network integration", "Gated", "FreeRADIUS, NAS inventory, gateway adapters, session management, provisioning and reconciliation. Gate: laboratory validation of OPNsense/MikroTik capabilities (TAD items 1-3), the accounting data-path decision (F-05), and the CGNAT/overlay plan (R-13)."],
      ["6. Promotions and FUP", "Ready with conditions", "Promotion engine, entitlements, FUP configuration, evaluation, enforcement, notifications. The engine can be built against the recommended defaults immediately; customer-facing use requires theme H and I approvals (17, 18-27)."],
      ["7. Production hardening", "Gated", "Security assessment, load testing, backup and restore, monitoring, runbooks, UAT. Gate: provisional NFR targets (F-08) and RPO/RTO values approved so the tests have something to test against."],
      ["8. Advertising capabilities", "Deferred", "Advertiser onboarding, campaigns, placements, analytics, billing and settlement. Deliberately later-phase; data structures reserved. Only decision 10 must eventually be taken, and not soon."],
    ],
    [22, 16, 62],
    { fontSize: 18, headerFontSize: 19 }
  ));
  c.push(p("Summarised: **Stages 1-2 are actionable within days of the decision sprint; Stages 3 and 5 are the two hard gates**; Stage 6 is buildable but not launchable until the FUP baseline is approved; and Stage 8 is a conscious deferral, not a gap.", { after: 160 }));

  c.push(h2("8.2 What Can Start Immediately"));
  c.push(p("Six workstreams have no dependencies at all and can begin in parallel the moment the owner approves this report's direction:"));
  c.push(numItem("start-now", "Stage 1 engineering foundation, exactly as specified in the TAD section 23, including the Docker development environment and CI/CD pipeline."));
  c.push(numItem("start-now", "The requirements traceability matrix seeded from Appendices A and B of this report, extended to design components and test cases as each stage plans."));
  c.push(numItem("start-now", "Gateway laboratory setup: procure or repurpose one OPNsense and one MikroTik device, define the capability test matrix (authentication, accounting, rate limiting, CoA, Disconnect, quota, session retrieval, dynamic policy) and execute it \u2014 the TAD capability registry provides the checklist."));
  c.push(numItem("start-now", "The consolidated decision register (Appendix C) circulated for the decision sprint, with theme C and D items first on the agenda."));
  c.push(numItem("start-now", "Design system scaffold: tokens, component library and information architecture per the UX document, using temporary brand values until Heedfx supplies approved assets."));
  c.push(numItem("start-now", "NFR draft targets: circulate the provisional values proposed in section 6.3 (and F-08) for approval so Stage 7 has testable thresholds."));
  c.push(p("None of these consumes decision budget, and each shortens the critical path to the two gated stages.", { after: 160 }));

  c.push(h2("8.3 Definition of Done and Testing Adequacy"));
  c.push(p("The TAD's technical definition of done (section 24) is strong: a module completes only with approved requirements, migrations, backend logic, API implementation, server-side permission enforcement, frontend integration, input validation, audit coverage, automated tests, error handling, monitoring, documentation, security review and acceptance evidence \u2014 and network-dependent modules additionally require validation against the real FreeRADIUS and gateway configuration. The SRS's fourteen test categories cover the hard cases (wallet concurrency, voucher inventory concurrency, accounting reconciliation, FUP boundaries, gateway enforcement). Two additions are recommended rather than required: first, a **chaos session** for accounting (duplicate events, missing Stops, NAS restarts, clock skew) executed against the chosen data path, since reconciliation bugs are notoriously invisible in happy-path testing; second, a **financial replay test** that replays a day's ledger against wallet balances and payment-provider records, which operationalises the reconciliation requirement and doubles as a production monitoring check."));

  // ─────────────────────────────────────────────────────────────
  // 9. Conclusions and Recommended Actions
  // ─────────────────────────────────────────────────────────────
  c.push(h1("9. Conclusions and Recommended Actions"));

  c.push(h2("9.1 Conclusions"));
  c.push(p("The Heedfx requirement set is **comprehensible, internally coherent and unusually implementation-ready**. The four documents chain correctly from business baseline to software specification to architecture to experience, and the disciplines that matter for this problem domain — financial atomicity and idempotency, separation of seven value types, gateway-enforced policy, capability-validated adapters, server-side authorisation and audited privileged operations — are not merely stated but designed in. The fourteen registered findings include one high-severity ambiguity (concurrent subscriptions per service) and six medium items, none of which requires structural redesign; all are resolvable in a SRS v1.1 revision plus a decision sprint. The 27 outstanding business decisions cluster into nine themes, and this report proposes a concrete, reversible resolution for each so the business can approve a full baseline in one sitting. Build readiness is real: Stage 1 and most of Stage 2 can start immediately, while Stages 3 and 5 wait only on their named decisions and laboratory validations."));
  c.push(callout("Recommendation to the project owner",
    "Approve the conditional-go verdict. Run the decision sprint within two weeks using Chapter 7 and Appendix C, commission the gateway laboratory in parallel, instruct the delivery team to start Stage 1 now, and schedule SRS v1.1 to fold in findings F-01 to F-14. Review FUP defaults three months after launch with real consumption data."));

  c.push(h2("9.2 Prioritised Actions"));
  c.push(p("Eight actions, in priority order, with suggested owners:", { keepNext: true }));
  c.push(numItem("actions", "**Resolve the nine gating decisions** (themes A-D, H, I) in a single decision sprint; adopt this report's recommendations as the default proposal (owner: project owner with finance and operations; within two weeks)."));
  c.push(numItem("actions", "**Start Stage 1** and seed the traceability matrix from Appendices A-B (owner: delivery lead; immediate)."));
  c.push(numItem("actions", "**Commission gateway laboratory validation** for OPNsense and MikroTik against the capability matrix, including the CGNAT/overlay management plan (owner: network administrator; start immediately, conclude before Stage 5)."));
  c.push(numItem("actions", "**Select the payment provider** and with it the refund rails (F-13) and settlement reconciliation behaviour (owner: finance manager; before Stage 2 completes)."));
  c.push(numItem("actions", "**Issue SRS v1.1** folding in all fourteen findings, including the new reporting module catalogue and the NGN-only currency declaration (owner: specification author; alongside Stage 1)."));
  c.push(numItem("actions", "**Approve provisional NFR targets** (response-time, availability, RPO/RTO) so hardening has measurable exit criteria (owner: project owner with delivery lead; before Stage 7, proposed values in section 6.3)."));
  c.push(numItem("actions", "**Supply brand assets and UX open-decision answers** (tokens, logo, registration journey, notification preferences, FUP disclosure wording) to unblock high-fidelity design (owner: project owner with marketing; before Stage 4 UI)."));
  c.push(numItem("actions", "**Amend the BRD phase order** to match the TAD sequence (F-01) and record the consolidated decision register as the single source for open items (owner: specification author; with SRS v1.1)."));
  c.push(p("With these eight actions, the project moves from a well-documented intent to a governed build with no unowned risks. The documents have already done the hard intellectual work; the remaining task is decision hygiene and disciplined execution against the definition of done the TAD already prescribes.", { after: 200 }));

  return c;
}

module.exports = { build };
