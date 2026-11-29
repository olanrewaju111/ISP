// content-front.js — Chapters 1-3
const { h1, h2, h3, p, bullet, numItem, tableCaption, dataTable, callout } = require("./helpers");

function build() {
  const c = [];

  // ─────────────────────────────────────────────────────────────
  // 1. Executive Summary
  // ─────────────────────────────────────────────────────────────
  c.push(h1("1. Executive Summary"));
  c.push(p("This report presents an independent, deep-dive review of the four requirement documents that define the **Heedfx ISP Subscriber Management Platform**: the Business Requirements Document (HFX-ISP-BRD-001 v2.3), the Software Requirements Specification (HFX-ISP-SRS-001 v1.0), the Technical Architecture Document (HFX-ISP-TAD-001 v1.0) and the User Interface and User Experience Specification (HFX-ISP-UX-001 v1.0). All four are dated 16 November 2026 and form a coherent, hierarchical document set in which the BRD is the approved business baseline and the remaining three derive from it. The review covered comprehension, cross-document consistency, risk and feasibility, and build readiness, as requested."));
  c.push(p("The overall verdict is a **conditional go**. The document set is unusually disciplined for a venture-stage ISP: business rules and acceptance criteria are explicitly numbered (42 business rules, BR-001 to BR-042; 36 acceptance criteria, AC-001 to AC-036), the specification decomposes into 196 verifiable functional requirements across 18 modules, and the architecture deliberately avoids premature complexity through a modular monolith, adapter-isolated gateway integrations and append-only financial ledgers. The recurring design themes — strict separation of wallet money from data entitlements, atomic and idempotent money movement, gateway-side enforcement of network policy, and server-side authorisation everywhere — are exactly the disciplines that keep ISP/BSS platforms out of the most common failure modes."));
  c.push(p("Three conclusions stand out. **First**, the platform as specified is comprehensible and internally coherent: one core platform, one agent application and one customer mobile application, integrated with FreeRADIUS and OPNsense/MikroTik gateways behind a versioned REST API. **Second**, consistency across the four documents is strong at the concept level, but the review registered **14 findings** (one high severity, six medium, seven low), the most material being the unresolved question of whether one service may hold several concurrent active subscriptions, the thinness of reporting requirements relative to the BRD's reporting ambitions, and the unspecified FreeRADIUS-to-core data path. **Third**, delivery risk is concentrated in two places the documents themselves correctly identify: gateway capability validation (OPNsense/MikroTik must be proven against real firmware) and a backlog of **27 outstanding business decisions**, of which roughly nine gate near-term build stages."));
  c.push(p("Development can begin immediately on Stage 1 (engineering foundation) and on most of Stage 2 (core business domains); Stage 3 (agent commerce) and Stage 6 (promotions and FUP parameters) require business decisions first, and Stage 5 (AAA and network integration) is gated by a laboratory validation of the selected gateway. The recommended path, elaborated in Chapter 9, is a short **decision sprint** for the gating items, adoption of the BRD's recommended FUP defaults as an interim commercial baseline, and creation of a living requirements traceability matrix as the first Stage 1 deliverable."));
  c.push(callout("Overall verdict",
    "Conditional go. The document set is build-ready for Stages 1-2 as written. A one-to-two-week decision sprint covering nine gating business decisions, plus a gateway laboratory validation plan, clears the path for the remaining stages. No document requires a rewrite; all identified issues are amendable in SRS v1.1 and a consolidated decision register."));
  c.push(p("Chapters 2 and 3 establish what was reviewed and what the platform is, in plain language. Chapter 4 assesses each document on its own terms. Chapter 5 registers cross-document findings with evidence. Chapter 6 assesses risk and feasibility, including a capacity reality check. Chapter 7 works through all 27 outstanding business decisions with recommended resolutions. Chapter 8 scores build readiness by implementation stage, and Chapter 9 sets out prioritised actions. Appendices A-C provide a requirement-level traceability matrix, an acceptance-criteria coverage map and a consolidated decision register.", { after: 200 }));

  // ─────────────────────────────────────────────────────────────
  // 2. Review Scope, Method and Document Set
  // ─────────────────────────────────────────────────────────────
  c.push(h1("2. Review Scope, Method and Document Set"));

  c.push(h2("2.1 Purpose and Scope of This Review"));
  c.push(p("The purpose of this review is to establish, before implementation investment, whether the Heedfx requirement documents accurately and consistently describe a buildable platform, and to give the project owner a decision-ready view of gaps, risks and open choices. The review addresses four questions: (a) **comprehension** — what exactly will be built, for whom, and how it will earn money; (b) **consistency** — whether the four documents agree with each other and cover the business baseline without omission or contradiction; (c) **risk and feasibility** — where the delivery risk genuinely sits and whether the plan is realistic at the stated scale; and (d) **build readiness** — which work can start now and which is blocked by pending decisions or validations."));
  c.push(p("The review does not re-scope the business, does not redesign the architecture, and does not audit the underlying network engineering (RF planning, backhaul, Starlink capacity), which the documents themselves correctly flag as a separate validation workstream. Where this report recommends commercial parameter values, these are proposals to accelerate decision-making, not approved values; formal approval remains with the business as the BRD requires."));

  c.push(h2("2.2 Documents Reviewed"));
  c.push(p("Four documents were reviewed in full — 80 pages in total. Their identifiers, versions, statuses and roles in the document hierarchy are summarised below. The parent-child chain is explicit and correct in every document: the SRS and UX specification cite the BRD v2.3 as parent, and the Technical Architecture Document cites all three predecessors.", { keepNext: true }));
  c.push(tableCaption("Document set reviewed"));
  c.push(dataTable(
    ["Document", "ID / Version", "Status", "Length", "Role"],
    [
      ["Business Requirements Document (BRD)", "HFX-ISP-BRD-001 v2.3", "Approved Business Baseline", "13 pp", "Commercial baseline: objectives, scope, business rules (42), acceptance criteria (36), open decisions (27)"],
      ["Software Requirements Specification (SRS)", "HFX-ISP-SRS-001 v1.0", "Draft for validation", "17 pp", "196 functional requirements in 18 modules; lifecycle states; data entities (32); test categories"],
      ["Technical Architecture Document (TAD)", "HFX-ISP-TAD-001 v1.0", "Proposed Architecture Baseline", "30 pp", "Architecture principles, modular monolith design, data/API/financial/AAA architecture, deployment, risks"],
      ["UI/UX Specification (UX)", "HFX-ISP-UX-001 v1.0", "Draft for design validation", "20 pp", "Design system, navigation, screen requirements for the three applications, UX acceptance criteria"],
    ],
    [22, 20, 16, 9, 33],
    { fontSize: 19 }
  ));
  c.push(p("Terminology in this report follows the SRS definitions (Customer, Customer Account, Service, Subscription, Product, Voucher, Wallet, Promotional Entitlement, NAS, AAA, FUP, CoA, Interim-Update). A severity scale is used for findings: **High** — ambiguity or omission that would cause rework or incorrect behaviour if built as understood today; **Medium** — gap that must be closed before the affected stage completes; **Low** — editorial or consistency item, fix at the next document revision.", { after: 200 }));

  c.push(h2("2.3 Review Method"));
  c.push(p("Each document was read in full, then cross-referenced along three axes: requirement-to-requirement (business rule to functional requirement to acceptance criterion), concept-to-artefact (each SRS module to its TAD design counterpart and UX screens), and register-to-register (the BRD's open-decision list against the SRS open-requirements list and the TAD's architecture-validation list). Quantitative claims in this report — 42 business rules, 36 acceptance criteria, 196 functional requirements, 32 data entities — were verified programmatically against extracted document text rather than counted by eye. Where the report cites arithmetic (for example, accounting event rates in Chapter 6), the calculation is stated in full so it can be independently checked."));

  // ─────────────────────────────────────────────────────────────
  // 3. Platform Comprehension Summary
  // ─────────────────────────────────────────────────────────────
  c.push(h1("3. Platform Comprehension Summary"));

  c.push(h2("3.1 The Business in One View"));
  c.push(p("Heedfx Limited is establishing an ISP/WISP business with **Starlink as the initial upstream connectivity provider**, serving two subscriber classes: residential broadband (planning target of approximately 50 customers) and public hotspot access (planning target of up to 500 concurrent users). The documents are careful to describe these as planning targets rather than verified network capacity commitments — a discipline that recurs throughout the set and protects the business from over-promising. Revenue flows through four channels: direct subscription sales to customers (fixed-data, unlimited, speed-rated, hybrid, time-based, promotional and complimentary products), prepaid wallet funding, wholesale voucher distribution through agents who purchase inventory at a discount and resell it, and — in a later phase — advertising placements built on data structures that are laid down now but kept commercially dormant."));
  c.push(p("The commercial model is fully prepaid: customers fund an NGN wallet, subscriptions are purchased from wallet funds or through a payment provider, auto-renewal debits the full renewal price only when funds suffice, and no partial debits are permitted. Agents do not earn commissions on voucher generation; they own inventory they have paid for, which the documents call out explicitly as the approved model. This choice materially simplifies financial accounting and eliminates an entire class of commission-dispute risk."));

  c.push(h2("3.2 Three Independently Deployable Applications"));
  c.push(p("The solution comprises three applications that share one authoritative backend. The **Core ISP Management Platform** is the system of record: it owns customers, accounts, services, subscriptions, products, agents, voucher inventory, wallets, payments, promotions, FUP policies, network integration, support, reporting and audit, and exposes them through a versioned REST API under /api/v1/. The **Agent Application** (initially a responsive React/Next.js web application or PWA) serves wholesale purchase, inventory management, sales and agent reporting. The **Customer Mobile Application** (Flutter) provides self-service for accounts, multiple services, subscriptions, wallet, usage, FUP status, promotions and support. The backend remains authoritative for balances, subscription status, payments and entitlement decisions; neither satellite application may calculate balances or entitlements itself, and neither may touch the core database, the FreeRADIUS database or network devices directly."));

  c.push(h2("3.3 The Five Core Flows"));
  c.push(p("Five flows explain most of the platform. Understanding them is the fastest way for a non-technical stakeholder to grasp what is being built."));
  c.push(bullet("**Subscription purchase and activation.** A customer (or authorised staff) selects a service and product, pays from wallet or payment provider, and either activates immediately or schedules a future activation. Purchase time is deliberately distinguished from activation time; scheduled subscriptions are stored with an explicit UTC activation timestamp and processed by an idempotent background scheduler, and they cannot activate early. Subscription purchase creates a durable commercial record **before** network provisioning is attempted, and commercial activation status is tracked separately from network provisioning status."));
  c.push(bullet("**Wallet and automatic renewal.** Every customer account carries a prepaid NGN wallet recorded in an append-only ledger. Every credit and debit is atomic, idempotent and uniquely referenced; duplicate payment provider callbacks cannot create duplicate credits. When auto-renewal is enabled, the engine checks the wallet before expiry and debits the full renewal price or nothing at all, with configurable retries, grace periods and eventual restriction or suspension."));
  c.push(bullet("**Agent wholesale voucher chain.** The platform generates unpredictable voucher codes in batches linked to products. A central inventory holds available stock; an agent purchase is a single atomic transaction that validates agent status and limits, transfers inventory ownership, records the wholesale cost snapshot and posts the financial entries. Selling a voucher and redeeming it are separate events with separate states, and a voucher can never be redeemed twice."));
  c.push(bullet("**Hotspot and subscriber access through AAA.** FreeRADIUS authenticates subscribers and vouchers and authorises them according to current subscription and entitlement state. Accounting-Start, Interim-Update (initially 300 seconds, configurable after load testing) and Accounting-Stop events are ingested with duplicate detection, ordering tolerance, counter-rollover handling and missing-Stop reconciliation. Strict quota enforcement never relies on periodic accounting alone; it uses NAS-side quota attributes, CoA, Disconnect or gateway APIs."));
  c.push(bullet("**Fair Usage Policy lifecycle.** Versioned FUP policies attach to products, measure download, upload or combined usage over daily, weekly, monthly or subscription-cycle windows, and notify customers at configurable thresholds (50%, 75%, 90%, 100% recommended). On threshold breach, the platform creates an enforcement intent, dispatches it through the gateway adapter (for example, a reduced-speed policy via CoA), records the outcome, and retries or escalates on failure. FUP is distinct from network-wide congestion management, is normally per subscription, and reduced speed — not suspension — is the recommended default post-threshold action for unlimited plans."));
  c.push(p("Notifications wrap all of these flows (registration, verification, payment, wallet activity, subscription events, expiry, renewal, usage, FUP, promotions, voucher redemption, restriction and support), delivered in-app and through pluggable SMS, email and push providers. A ticketing module with categories, priorities, assignment, escalation and resolution reporting closes the support loop."));

  c.push(h2("3.4 The Separation-of-Balances Principle"));
  c.push(p("The single most important architectural theme — stated in the BRD, enforced in the SRS and hardened in the TAD — is that **seven kinds of value must never collapse into one generic balance field**: customer wallet money, paid subscription data allowance, promotional data entitlement, voucher inventory, agent financial balance or purchase funding, RADIUS accounting counters, and gateway-enforced network state. Each has its own entities, its own ledger or counter semantics, and its own reconciliation path. The practical consequences are visible everywhere: funding a wallet never activates a subscription; promotional benefits are non-cashable and non-transferable by default; promotional entitlements never merge into paid balances; wholesale cost is snapshotted at purchase; and financial corrections are recorded as reversal or adjustment entries rather than silent overwrites. For the project owner, this principle is the platform's main defence against the financial-integrity failures that plague small-ISP billing systems."));

  c.push(h2("3.5 Technology and Deployment Shape"));
  c.push(p("The technology direction is conventional and low-risk, chosen for operational simplicity at small scale rather than fashion. The table below consolidates the stack decisions and their stated rationale.", { keepNext: true }));
  c.push(tableCaption("Consolidated technology direction (BRD section 20, TAD sections 4-21)"));
  c.push(dataTable(
    ["Layer", "Choice", "Stated rationale"],
    [
      ["Backend", "Django + Django REST Framework", "Strong business-application and API framework; modular monolith with domain boundaries"],
      ["Admin / agent frontends", "React / Next.js", "Independent web applications; agent initially as responsive web or PWA"],
      ["Customer mobile", "Flutter", "Cross-platform customer application"],
      ["Database", "PostgreSQL (+ PostGIS optional)", "Transactional integrity; geospatial support for service locations"],
      ["Cache / task broker", "Redis with Celery", "Caching and scheduled/asynchronous workloads; RabbitMQ deliberately deferred"],
      ["AAA", "FreeRADIUS", "Established RADIUS implementation behind a controlled integration boundary"],
      ["Gateway integration", "Adapter pattern: OPNsense, MikroTik RouterOS", "Vendor-neutral operations with per-device capability validation"],
      ["Deployment", "Docker Compose on Ubuntu, Nginx reverse proxy", "Manageable initial topology; single server acknowledged as not high-availability"],
      ["Object storage", "MinIO", "Self-hosted storage for attachments, evidence, images, reports"],
      ["Observability", "Prometheus, Grafana, Sentry", "Metrics, dashboards and error monitoring; structured logs"],
    ],
    [20, 30, 50],
    { fontSize: 19 }
  ));
  c.push(p("The initial deployment is a single containerised host holding the API, frontends, Celery worker and scheduler, PostgreSQL, Redis, MinIO, FreeRADIUS, Nginx and the monitoring stack, with a logical network of core router, core switch, backhaul, remote hubs with point-to-multipoint sectors, residential CPEs and hotspot access points. An illustrative VLAN plan (management, residential, hotspot, backhaul, CCTV/IoT) is provided. The documents correctly note that this topology must pass capacity, security and availability review, and that the RF layer is outside the platform's control.", { after: 200 }));

  return c;
}

module.exports = { build };
