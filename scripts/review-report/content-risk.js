// content-risk.js — Chapters 6-7
const { h1, h2, h3, p, bullet, tableCaption, dataTable, callout } = require("./helpers");

function build() {
  const c = [];

  // ─────────────────────────────────────────────────────────────
  // 6. Risk and Feasibility Assessment
  // ─────────────────────────────────────────────────────────────
  c.push(h1("6. Risk and Feasibility Assessment"));

  c.push(h2("6.1 Feasibility Verdict"));
  c.push(p("The platform as specified is **feasible with mainstream technology and modest infrastructure**. Nothing in the requirement set requires research-grade engineering: prepaid wallet billing, voucher inventory, RADIUS AAA and gateway policy enforcement are solved problem classes, and the architecture deliberately chooses boring, well-trodden components (Django, PostgreSQL, FreeRADIUS, Redis/Celery) rather than exotic ones. The genuine difficulty is not algorithmic but operational: proving that the selected gateway firmware actually supports the enforcement primitives the platform assumes (rate limiting, CoA, Disconnect, quota attributes), and running the financial and accounting machinery without ever losing or duplicating a transaction. The documents already contain the right mitigations for the second difficulty; the first needs the laboratory workstream described in Chapter 8 to start early."));
  c.push(p("Two feasibility constraints deserve the owner's attention. First, the platform cannot fix the network: if the Starlink uplink, backhaul or radio sectors cannot carry the intended concurrent load, no software will help, which is why the documents correctly label capacity figures as planning targets. Second, the single-server initial topology is acceptable at the stated scale but is a conscious availability trade-off — a reboot interrupts authentication for every online customer until FreeRADIUS and the core return, so the RPO/RTO decision (TAD validation item 8) should be treated as a business decision about tolerated downtime, not an engineering detail."));

  c.push(h2("6.2 Risk Register"));
  c.push(p("The register below consolidates the twelve risks the TAD itself declares (section 22) with four additional risks identified by this review (R-13 to R-16). Likelihood and impact are qualitative: Low, Medium, High. Every mitigation listed is already present in the documents unless marked (new), in which case the mitigation is this review's recommendation.", { keepNext: true }));
  c.push(tableCaption("Consolidated risk register"));
  c.push(dataTable(
    ["ID", "Risk", "L", "I", "Mitigation"],
    [
      ["R-01", "RADIUS accounting delay skews usage and delays FUP evaluation", "High", "Med", "Gateway-side enforcement for strict quotas; reconciliation jobs; 300 s Interim-Update as configurable baseline"],
      ["R-02", "Selected gateway lacks required capabilities (CoA, quota, rate limits)", "Med", "High", "Capability registry with per-device validation; laboratory tests before Stage 5 sign-off"],
      ["R-03", "Duplicate payment callbacks create duplicate wallet credits", "Med", "High", "Callback signature verification, idempotency keys, one-time credit rule (FR-WAL-006), reconciliation"],
      ["R-04", "Concurrent wallet spending produces negative or inconsistent balances", "Med", "High", "Atomic transactions with balance locking; full-or-nothing renewal debits; concurrency tests defined in SRS 13"],
      ["R-05", "Voucher overselling or duplicate redemption corrupts inventory", "Low", "High", "Atomic inventory allocation; ownership-exclusivity rule; sale and redemption as separate events; unpredictable codes"],
      ["R-06", "Paid subscription fails to provision at the gateway after successful payment", "Med", "High", "Durable record before provisioning; enforcement-intent tracking with retry state; commercial status kept distinct from network status"],
      ["R-07", "Queue backlog delays activations, renewals and notifications", "Med", "Med", "Queue-depth monitoring and alerts; retry policies; worker scaling path (stateless workers)"],
      ["R-08", "Single-server failure interrupts all services including AAA", "Low", "High", "Acknowledged in TAD 16.1; backups plus restoration tests; HA and RPO/RTO decisions listed for validation"],
      ["R-09", "Unbounded reporting queries degrade the database", "Med", "Med", "Indexing, pagination, reporting optimisation listed as TAD mitigations; reinforces F-02 report catalogue discipline"],
      ["R-10", "FUP miscalculation causes customer disputes", "Low", "Med", "Immutable raw accounting events; counter-per-window design; enforcement audit trail; disclosed thresholds"],
      ["R-11", "Misleading unlimited-plan configuration creates regulatory exposure", "Low", "High", "BR-030/BR-031 disclosure rules; approval workflow for product terms; reduced-speed default for unlimited plans"],
      ["R-12", "Premature microservice decomposition raises delivery cost", "Low", "Med", "Modular monolith first; split only on measurable need (TAD principle 4, section 5)"],
      ["R-13", "CGNAT on Starlink uplinks blocks remote NAS management and CoA delivery (new)", "Med", "High", "Plan an overlay network (WireGuard or equivalent) or public-IP arrangement for managed gateways; add to TAD section 17 and validation list"],
      ["R-14", "Decision backlog stalls sprints or forces improvised parameters (new)", "Med", "Med", "Decision sprint for the nine gating items (section 7.3); consolidated register in Appendix C with owners and deadlines"],
      ["R-15", "Dependence on a single upstream (Starlink) for connectivity and resale terms", "Med", "High", "Already flagged in BRD 22 (resale terms verification); keep contract fallback options; capacity validation before launch"],
      ["R-16", "Payment provider behaviour (Nigerian rails, settlement timing) diverges from assumptions (new)", "Med", "Med", "Provider selection is TAD validation item 4; adapter pattern isolates provider specifics; reconciliation catches settlement drift"],
    ],
    [8, 34, 7, 7, 44],
    { fontSize: 18, headerFontSize: 19 }
  ));
  c.push(p("The register's centre of gravity is clear: **money integrity risks are already engineered against** (R-03 to R-05 have design-level mitigations that this review considers adequate), while **network-facing risks (R-02, R-13, R-15) remain open until laboratory validation and contract verification complete**. This is the correct risk distribution for a pre-build document set: the risks that remain are ones the project can retire by scheduling work, not by redesign.", { after: 160 }));

  c.push(h2("6.3 Capacity Reality Check"));
  c.push(p("The stated scale is small by platform standards, and the arithmetic confirms that the single-server initial deployment is plausible. With up to 500 concurrent hotspot sessions and a 300-second Interim-Update interval, steady-state accounting load is 500 \u00f7 300 \u2248 **1.7 accounting events per second** (approximately 6,000 events per hour, or about 144,000 events per day for a continuously full hotspot estate). Even the pathological case — every hotspot user reconnecting simultaneously after a site power cut — produces roughly 1.7 authentication requests per second if reconnects spread over five minutes, which FreeRADIUS and PostgreSQL handle without special measures. Residential load at 50 subscribers is negligible against these figures. The genuinely load-bearing variables are therefore not transaction volume but: **accounting ingestion burst tolerance** (restart storms), **queue backpressure** under notification bursts, and **database growth** from raw accounting retention — the last of which deserves a retention policy (the TAD requires raw events to be preserved for reconciliation, but no retention duration is specified; this review recommends defining one, for example 90-180 days of raw events with aggregated usage kept indefinitely)."));

  // ─────────────────────────────────────────────────────────────
  // 7. Outstanding Business Decisions — Analysis and Recommendations
  // ─────────────────────────────────────────────────────────────
  c.push(h1("7. Outstanding Business Decisions: Analysis and Recommendations"));
  c.push(p("The BRD lists 27 decisions that remain pending formal approval. Left unmanaged, such a list blocks sprints piecemeal; this chapter therefore groups the 27 items into nine themes, assesses the impact of each, and proposes a concrete resolution the business can approve, amend or reject in a single sitting. The proposals deliberately favour simplicity and reversibility: every recommendation can be implemented with the architecture as written, and none forecloses a later change of commercial policy. Appendix C consolidates the same material as a register with blocking-stage annotations."));

  c.push(h2("7.1 Decision Landscape by Theme"));
  c.push(tableCaption("The 27 open decisions grouped into nine themes"));
  c.push(dataTable(
    ["Theme", "Decisions (BRD numbering)", "Count"],
    [
      ["A. Agent commercial model", "1 agent funding methods; 2 agent retail pricing controls; 3 unsold voucher returns", "3"],
      ["B. Voucher economics", "4 voucher validity commencement (shares with theme A item 3)", "1"],
      ["C. Money movement", "5 wallet refundability; 6 scheduled purchase cancellation", "2"],
      ["D. Subscription semantics", "7 multiple active subscriptions per service; 8 residential billing calendar vs duration", "2"],
      ["E. Identity and compliance", "9 customer verification requirements", "1"],
      ["F. Growth options", "10 advertising pricing and approval model; 11 referral programme; 12 service roaming", "3"],
      ["G. Operations", "13 RADIUS accounting frequency; 14 support hours and escalation; 15 renewal retry schedule; 16 renewal grace period", "4"],
      ["H. Promotions governance", "17 promotional approval thresholds", "1"],
      ["I. FUP parameter set", "18 applicability by product; 19 thresholds; 20 measurement method; 21 measurement period; 22 post-FUP speeds; 23 post-FUP action; 24 promotional data treatment; 25 residential vs hotspot differences; 26 congestion-management rules; 27 FUP exception approval", "10"],
    ],
    [26, 66, 8],
    { fontSize: 19, centerCols: [2] }
  ));
  c.push(p("Theme I is the largest but is also the one with the strongest existing groundwork: the BRD's section 26 already recommends a coherent default set, so the decision reduces to adopting (or adjusting) a stated baseline. Themes F and E can be deferred safely. The remaining themes gate specific build stages and are analysed individually below.", { after: 160 }));

  c.push(h2("7.2 Theme Analysis and Recommended Resolutions"));
  c.push(h3("Theme A — Agent commercial model (decisions 1-3)"));
  c.push(p("**Impact.** Blocks Stage 3 entirely: the agent purchase transaction must debit something, and retail pricing must be enforced somewhere. **Recommendation.** (1) Fund agent purchases through an **agent prepaid balance** on the same append-only ledger pattern as the customer wallet — agents top up via bank transfer or payment provider, purchases debit atomically, and credit terms are avoided entirely in v1. This reuses proven wallet machinery and eliminates credit risk. (2) Give administrators **per-product minimum and maximum retail price bounds** for wholesale products, enforced server-side at sale; agents set their own price within bounds. (3) Start with **no unsold-voucher returns**: unsold stock simply expires per the voucher validity rule, keeping inventory accounting clean; revisit returns only if agent churn evidence shows the policy hurts recruitment."));

  c.push(h3("Theme B — Voucher validity commencement (decision 4)"));
  c.push(p("**Impact.** Shapes agent stock liabilities and customer-facing disclosure. **Recommendation.** Adopt a **dual-date model**: each voucher carries an inventory expiry (sell-by, set at generation) and a service validity window that starts at redemption. Agents must sell before the sell-by date; customers get the full purchased validity from the moment they redeem. This is the industry-standard treatment, fits the existing ten-state voucher machine without modification, and is straightforward to disclose on the voucher itself."));

  c.push(h3("Theme C — Money movement (decisions 5-6)"));
  c.push(p("**Impact.** Affects finance operations and customer trust; refund policy errors are a reputational trap. **Recommendation.** (1) **Wallet refundability**: refunds reverse to the original payment rail where the provider supports reversals (provider decision pending, TAD validation item 4), otherwise credit back to the wallet; never pay refunds to arbitrary bank accounts in v1; require finance approval above a configurable threshold; spent subscription value is not refundable once the service period has started, unless granted as a service-recovery promotion. (2) **Scheduled purchase cancellation**: allow cancellation while a subscription is in Scheduled or Pending Payment state, reversing the wallet debit in full (or voiding the payment intent); once activation has occurred, normal (non-)refund rules apply."));

  c.push(h3("Theme D — Subscription semantics (decisions 7-8)"));
  c.push(p("**Impact.** Decision 7 is finding F-03 — the highest-severity open item. **Recommendation.** (1) **Exactly one active subscription per service at any moment**; additional purchases for the same service enter the Scheduled state and queue behind the active subscription; the rule is enforced at purchase time with an explicit customer message, and authorisation, FUP binding and renewal become deterministic. (2) **Duration-based residential billing** for v1: validity runs from activation for the product's configured period, which matches the activation-based prepaid model already in the documents; calendar-month billing can be added later as a product-approval option once the customer base justifies the complexity."));

  c.push(h3("Theme E — Identity and compliance (decision 9)"));
  c.push(p("**Impact.** Registration friction versus regulatory posture; interacts with NCC expectations and NDPA data minimisation. **Recommendation.** For v1, require **phone number verification by OTP plus optional email verification**, collect the minimum identity data needed for account operation, and defer any national-ID (NIN) capture until a regulatory requirement is confirmed in writing — the platform's verification entity model (CustomerVerification in the TAD data domain) already supports adding a stronger level later without schema surgery. Record the decision and its rationale in the compliance register the BRD section 22 implies."));

  c.push(h3("Theme F — Growth options (decisions 10-12)"));
  c.push(p("**Impact.** None on initial build if consciously deferred; dangerous only if left ambiguous. **Recommendation.** (1) Advertising pricing and approval model: **defer to Stage 8** — the data structures (advertiser, campaign, placement) are already reserved and isolated, which is all that v1 needs. (2) Referral programme: **defer**; if pursued later, run referrals as promotions (theme H machinery) so benefits stay non-cashable under BR-019. (3) Service roaming between locations: **defer**; bind each service to its location in v1, and treat roaming as a future service-relocation workflow extension. Each deferral should be recorded with a review trigger (for example, revisit roaming when a second hub location goes live)."));

  c.push(h3("Theme G — Operations (decisions 13-16)"));
  c.push(p("**Impact.** These parameters shape daily operations and customer experience more than any other theme. **Recommendation.** (1) **RADIUS accounting frequency**: keep 300 seconds as the BRD recommends and re-decide only after Stage 7 load testing, exactly as BR-021 anticipates. (2) **Support hours**: define published business hours (for example weekdays 08:00-18:00 Africa/Lagos) with a 24/7 on-call path for total-outage incidents; encode the two tiers in the ticket priority/escalation matrix the SRS support module already supports. (3) **Renewal retry schedule**: attempt renewal at 72 hours and again at 24 hours before expiry, plus at expiry — three attempts, each notifying the customer; every value configurable as FR-REN-010 requires. (4) **Grace period**: 48 hours of restricted service (retain authentication at reduced or normal speed per product policy) before suspension, with BR-032's reduced-speed default as the natural grace state for unlimited plans."));

  c.push(h3("Theme H — Promotions governance (decision 17)"));
  c.push(p("**Impact.** Controls misuse risk of the promotion engine without slowing marketing. **Recommendation.** Require **explicit approval when a promotion grant exceeds either 100 recipients or a notional benefit value the finance owner sets** (the approval object already exists in FR-PRO-008); routine small grants allocate immediately under marketing-manager authority. This matches the existing high-value-approval pattern in the UX confirmation rules."));

  c.push(h3("Theme I — FUP parameter set (decisions 18-27)"));
  c.push(p("**Impact.** Ten interlocking parameters; individually trivial, collectively the most customer-visible commercial policy in the platform. **Recommendation.** **Adopt the BRD section 26 recommended defaults as the interim approved baseline** for v1, with the illustrative thresholds (Residential Standard 10/5 Mbps with 500 GB post-threshold 2/1 Mbps; Residential Premium 20/10 Mbps with 1 TB post-threshold 5/2 Mbps) validated against actual Starlink capacity before launch: monthly measurement period; per-subscription counters; download/upload/combined configurability; notifications at 50/75/90/100%; reduced speed as the unlimited-plan default action; reset at period boundary; gateway enforcement; promotional data treatment explicitly configured per product (recommendation: promotional data counts toward FUP thresholds at half weight or is excluded — pick one, disclose it); congestion management owned by the network team outside the platform (BR-038); and FUP exceptions approval-restricted to the network administrator role. Schedule a **three-month post-launch review** of real consumption data before finalising permanent values. This converts ten open items into one adoptable baseline plus one scheduled review.", { after: 160 }));

  c.push(h2("7.3 Decision-to-Stage Dependency Map"));
  c.push(p("The map below shows which themes gate which implementation stages (TAD section 23 numbering), so the decision sprint can be sequenced rather than attempted all at once. Themes E and F do not gate any initial stage and can be scheduled opportunistically.", { keepNext: true }));
  c.push(tableCaption("Which decisions gate which build stages"));
  c.push(dataTable(
    ["Stage", "Blocked by", "Notes"],
    [
      ["Stage 1 \u2014 Engineering foundation", "None", "Can start immediately; add the RTM and the FreeRADIUS data-path decision (F-05) to this stage"],
      ["Stage 2 \u2014 Core business domains", "C (5, 6), D (7, 8)", "Payments integration also awaits provider selection (TAD validation item 4)"],
      ["Stage 3 \u2014 Agent commercial operations", "A (1-3), B (4)", "Agent balance and pricing rules must exist before the purchase transaction is built"],
      ["Stage 4 \u2014 Customer application", "D (8), E (9) partially", "Registration journey also needs UX open decisions (brand tokens, verification copy)"],
      ["Stage 5 \u2014 AAA and network integration", "Gateway validation (TAD items 1-3, F-05, R-13)", "Laboratory capability tests before any production enforcement reliance"],
      ["Stage 6 \u2014 Promotions and FUP", "H (17), I (18-27)", "Engine can be built against defaults; parameters need approval before customer-facing use"],
      ["Stage 7 \u2014 Production hardening", "NFR targets (F-08), RPO/RTO (TAD item 8)", "Provisional targets recommended in this report; validated by load tests"],
      ["Stage 8 \u2014 Advertising", "F (10) only", "Deliberately deferred; data structures already reserved"],
    ],
    [30, 34, 36],
    { fontSize: 18, headerFontSize: 19 }
  ));
  c.push(p("Read as a critical path: the decision sprint must resolve **C and D before Stage 2 begins, A and B before Stage 3, and I and H before any customer-facing FUP or promotion goes live**. Theme G can be decided in the same sitting as Stage 2 or during Stage 4; nothing in it blocks data modelling.", { after: 200 }));

  return c;
}

module.exports = { build };
