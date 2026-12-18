// Heedfx ISP — Production Readiness Checklist & Go-Live Plan (docx)
// Recipe R1 (Pure Paragraph Left) + DM-1 Deep Cyan palette. English document.
// 3-section architecture: cover (no page#) -> front matter (TOC, Roman) -> body (Arabic from 1).
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  Header, Footer, PageNumber, NumberFormat, AlignmentType, HeadingLevel,
  WidthType, BorderStyle, ShadingType, TableLayoutType, SectionType,
  TableOfContents, PageBreak,
} = require("docx");
const fs = require("fs");

// ---------------------------------------------------------------- palette (DM-1)
const PAL = {
  bg: "162235", accent: "37DCF2",
  cover: { titleColor: "FFFFFF", subtitleColor: "B0B8C0", metaColor: "90989F", footerColor: "687078" },
  primary: "162235", body: "000000", secondary: "5B6B7D",
  table: { headerBg: "1B6B7A", headerText: "FFFFFF", accentLine: "1B6B7A", innerLine: "C8DDE2", surface: "EDF3F5" },
};
const NB = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const noBorders = { top: NB, bottom: NB, left: NB, right: NB };
const allNoBorders = { top: NB, bottom: NB, left: NB, right: NB, insideHorizontal: NB, insideVertical: NB };
const FONT = { ascii: "Times New Roman", eastAsia: "SimSun" };
const HFONT = { ascii: "Times New Roman", eastAsia: "SimHei" };

// ---------------------------------------------------------------- cover title layout (English width factor)
function splitTitleLines(title, charsPerLine) {
  if (title.length <= charsPerLine) return [title];
  const breakAfter = new Set([..."-_/&", " ", "\t"]);
  const lines = [];
  let remaining = title;
  while (remaining.length > charsPerLine) {
    let breakAt = -1;
    for (let i = charsPerLine; i >= Math.floor(charsPerLine * 0.6); i--) {
      if (i < remaining.length && breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
    }
    if (breakAt === -1) {
      const limit = Math.min(remaining.length, Math.ceil(charsPerLine * 1.3));
      for (let i = charsPerLine + 1; i < limit; i++) {
        if (breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
      }
    }
    if (breakAt === -1) breakAt = charsPerLine;
    lines.push(remaining.slice(0, breakAt).trim());
    remaining = remaining.slice(breakAt).trim();
  }
  if (remaining) lines.push(remaining);
  if (lines.length > 1 && lines[lines.length - 1].length <= 2) {
    const last = lines.pop();
    lines[lines.length - 1] += " " + last;
  }
  return lines;
}
function calcTitleLayout(title, maxWidthTwips, preferredPt = 40, minPt = 24) {
  const charWidth = (pt) => pt * 11; // English chars ~55% of CJK width
  const charsPerLine = (pt) => Math.floor(maxWidthTwips / charWidth(pt));
  let titlePt = preferredPt, lines;
  while (titlePt >= minPt) {
    const cpl = charsPerLine(titlePt);
    if (cpl < 2) { titlePt -= 2; continue; }
    lines = splitTitleLines(title, cpl);
    if (lines.length <= 3) break;
    titlePt -= 2;
  }
  if (!lines || lines.length > 3) { lines = splitTitleLines(title, charsPerLine(minPt)); titlePt = minPt; }
  return { titlePt, titleLines: lines };
}
function calcCoverSpacing(params) {
  const { titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0 } = params;
  const SAFETY = 1200;
  const usableHeight = pageHeight - marginTop - marginBottom - SAFETY;
  const titleHeight = titleLineCount * (titlePt * 23 + 200);
  const subtitleHeight = hasSubtitle ? (12 * 23 + 600) : 0;
  const englishLabelHeight = hasEnglishLabel ? (9 * 23 + 600) : 0;
  const metaHeight = metaLineCount * (10 * 23 + 100);
  const implicitParaHeight = 3 * 300;
  const contentHeight = titleHeight + subtitleHeight + englishLabelHeight + metaHeight + fixedHeight + implicitParaHeight;
  const remainingSpace = usableHeight - contentHeight;
  const safeRemaining = Math.max(remainingSpace, 400);
  const FOOTER_MIN = 800;
  const rawTop = Math.floor(safeRemaining * 0.45);
  const rawBottom = Math.floor(safeRemaining * 0.45);
  const bottomSpacing = Math.max(rawBottom, FOOTER_MIN);
  const topSpacing = Math.max(rawTop - Math.max(0, FOOTER_MIN - rawBottom), 400);
  const midSpacing = Math.max(safeRemaining - topSpacing - bottomSpacing, 0);
  return { topSpacing, midSpacing, bottomSpacing };
}

// ---------------------------------------------------------------- cover R1
function buildCoverR1(config) {
  const P = config.palette;
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 40, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length, fixedHeight: 400,
  });
  const accentLeft = { style: BorderStyle.SINGLE, size: 8, color: P.accent, space: 12 };
  const children = [];
  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));
  if (config.englishLabel) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: P.accent, space: 8 } },
      children: [new TextRun({ text: config.englishLabel.split("").join("  "), size: 18, color: P.accent, font: { ascii: "Arial", eastAsia: "SimHei" }, characterSpacing: 40 })],
    }));
  }
  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], size: titleSize, bold: true, color: P.cover.titleColor, font: { eastAsia: "SimHei", ascii: "Arial" } })],
    }));
  }
  if (config.subtitle) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 800 },
      children: [new TextRun({ text: config.subtitle, size: 24, color: P.cover.subtitleColor, font: { eastAsia: "Microsoft YaHei", ascii: "Arial" } })],
    }));
  }
  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      indent: { left: padL + 200, right: padR }, spacing: { after: 80 },
      border: { left: accentLeft },
      children: [new TextRun({ text: line, size: 24, color: P.cover.metaColor, font: { eastAsia: "Microsoft YaHei", ascii: "Arial" } })],
    }));
  }
  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));
  children.push(new Paragraph({
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: P.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerLeft || "", size: 16, color: P.cover.footerColor, font: { ascii: "Arial" } }),
      new TextRun({ text: "                                        " }),
      new TextRun({ text: config.footerRight || "", size: 16, color: P.cover.footerColor, font: { ascii: "Arial" } }),
    ],
  }));
  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({ shading: { type: ShadingType.CLEAR, fill: P.bg }, borders: noBorders, children })],
    })],
  })];
}

// ---------------------------------------------------------------- body helpers
function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1, spacing: { before: 360, after: 160, line: 312 },
    children: [new TextRun({ text, bold: true, size: 32, color: PAL.primary, font: HFONT })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2, spacing: { before: 260, after: 120, line: 312 },
    children: [new TextRun({ text, bold: true, size: 28, color: PAL.primary, font: HFONT })],
  });
}
function body(text, opts = {}) {
  const runs = Array.isArray(text) ? text : [new TextRun({ text, size: 24, color: PAL.body, font: FONT })];
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED, spacing: { line: 312, after: opts.after ?? 120 },
    children: runs,
  });
}
function run(text, o = {}) { return new TextRun({ text, size: 24, color: PAL.body, font: FONT, ...o }); }
function caption(num, text) {
  return new Paragraph({
    keepNext: true, spacing: { before: 160, after: 80, line: 312 },
    children: [new TextRun({ text: "Table " + num + ": " + text, bold: true, size: 21, color: PAL.secondary, font: FONT })],
  });
}
function cell(text, o = {}) {
  const paras = Array.isArray(text) ? text : [text];
  return new TableCell({
    width: { size: o.w, type: WidthType.PERCENTAGE },
    margins: { top: 60, bottom: 60, left: 120, right: 120 },
    shading: o.fill ? { type: ShadingType.CLEAR, fill: o.fill } : undefined,
    verticalAlign: "top",
    children: paras.map((t) => new Paragraph({
      spacing: { line: 312 },
      children: [new TextRun({ text: String(t), size: 21, bold: o.bold || false, color: o.color || PAL.body, font: FONT })],
    })),
  });
}
function makeTable(headers, widths, rows) {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: PAL.table.accentLine },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: PAL.table.accentLine },
      left: NB, right: NB,
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: PAL.table.innerLine },
      insideVertical: { style: BorderStyle.SINGLE, size: 2, color: PAL.table.innerLine },
    },
    rows: [
      new TableRow({
        tableHeader: true, cantSplit: true,
        children: headers.map((t, i) => cell(t, { w: widths[i], bold: true, color: PAL.table.headerText, fill: PAL.table.headerBg })),
      }),
      ...rows.map((r, ri) => new TableRow({
        cantSplit: true,
        children: r.map((t, i) => cell(t, { w: widths[i], fill: ri % 2 === 1 ? PAL.table.surface : undefined })),
      })),
    ],
  });
}

// ================================================================ CONTENT
const bodyChildren = [];

// ---- 1. Executive summary
bodyChildren.push(h1("1. Executive Summary"));
bodyChildren.push(body("This document turns the Heedfx ISP project's conditional-go verdict into an actionable path to production. The platform build is complete for Stages 1, 2, 4, 5 and 6 of the Technical Architecture Document's delivery sequence: the core business domains, the customer web console, the customer mobile application, AAA integration against a real FreeRADIUS 3.2.7 laboratory, and the promotions and fair-usage engine are all implemented and covered by recorded verification suites. As of 2026-11-17 the business-rule traceability matrix stands at 39 of 42 rules Verified, with two rules gated behind the Stage 3 agent-commerce decision and one rule (advertising) parked as a Stage 8 data model. No rule remains in an unverified or partially verified state."));
bodyChildren.push(body("Three items block go-live and all three are operator actions rather than engineering work: pasting the real Flutterwave secret key and webhook hash, rotating the two laboratory RADIUS shared secrets and pinning the real NAS addresses, and building the signed Android package on a machine with the Flutter SDK. Every code path behind these items has already been verified, including the no-key 503 guard, forged-webhook 401 rejection, and the ten mobile API contract groups."));
bodyChildren.push(body("Beyond the blockers, this document provides the Stage 7 hardening material the Technical Architecture Document requires: a pre-go-live checklist across six operational areas, a load and resilience test plan grounded in the review report's capacity arithmetic, a day-of-cutover runbook, rollback triggers and steps, and a sign-off matrix with the standing decision gates. The project is ready to enter Stage 7 once the three P0 items clear."));

// ---- 2. Verification baseline
bodyChildren.push(h1("2. Verification Baseline & Current State"));
bodyChildren.push(body("The platform is a Next.js 16 modular monolith (src/) over a Prisma data layer, with the AAA path integrating FreeRADIUS 3.2.7 through the rlm_rest module (infra/) and a Flutter customer application (mobile/customer-app). Of the 196 functional requirements across the 18 SRS modules, 108 are explicitly annotated at their implementation anchors in code. All verification described here is repeatable: scripts/dev/verify-all.sh boots the full stack and re-runs every suite, a property that was demonstrated after a full sandbox recycle."));
bodyChildren.push(body("The verification baseline rests on six suites, each recorded in the verification evidence document with per-check results. Their combined effect is that every mechanism the 42 BRD business rules depend on has been exercised at least once against the live system, not merely inspected."));
bodyChildren.push(caption(1, "Verification suite index (results as of 2026-11-17)"));
bodyChildren.push(makeTable(
  ["Suite", "Scope", "Result"],
  [30, 48, 22],
  [
    ["FreeRADIUS lab NAS acceptance", "rlm_rest authorize/accounting: attribute sets, wrong-password and unknown-user rejects, Start-Interim-Stop lifecycle, counter dedup, gigaword assembly", "8/8 PASS"],
    ["Payments provider suite", "Provider registry, no-key 503 guard, forged-signature 401, simulated provider order/confirm flow, idempotent dedup", "10/10 PASS"],
    ["Flutterwave live request path", "Placeholder-key request reaches api.flutterwave.com; request shape and error mapping proven without real credentials", "PASS"],
    ["Mobile journey", "16-step customer journey over 10 /api/mobile/* route groups; self-record enforcement; cross-tenant access returns 404", "16/16 PASS"],
    ["Implemented-rules suite", "Renewal atomicity/idempotency, voucher lifecycle, promotion guards, FUP thresholds/enforcement incl. FR-FUP-015 knob both ways", "25/25 PASS"],
    ["Load & resilience scenarios (L1-L5)", "Auth restart storm at production pacing, accounting ingestion with duplicate interims, 50-way settlement concurrency, FUP sweep over 500 subscriptions, notification burst with racing schedulers", "38/38 PASS"],
    ["Sandbox-recycle re-verification", "Full stack rebuild from files only; all suites re-executed with identical results", "PASS"],
  ]
));
bodyChildren.push(body("Traceability closes the loop: the matrix maps all 42 business rules verbatim from the BRD to their implementing SRS requirements, implementation anchors and recorded verification. Coverage is 39 Verified, 2 Gated (Stage 3 agent commerce), 1 Data model (Stage 8 advertising); zero rules remain Implemented-only or Partial. The requirements review that authorised the build recorded 14 findings (one high-severity: concurrent subscriptions per service, resolved to a single-active model during the build) and 27 open business decisions grouped into nine themes; the standing gates in chapter 8 track what remains.", { after: 160 }));

// ---- 3. P0 blockers
bodyChildren.push(h1("3. P0 Go-Live Blockers"));
bodyChildren.push(body("Three items block the production cut-over. None requires new engineering: each is an operator action against code that is already verified. Each subsection states the exact steps, the accountable owner and the exit criterion that closes the item. Until all three exit, the platform must not accept production traffic."));
bodyChildren.push(h2("3.1 Flutterwave live credentials (P0-1)"));
bodyChildren.push(body("The payment adapter reads FLUTTERWAVE_SECRET_KEY and FLUTTERWAVE_SECRET_HASH from the environment only; the values were never provided during the build, so the live path is verified with a placeholder key. Steps: obtain the live (or test-mode, by policy) secret key and the webhook verif-hash secret from the Flutterwave dashboard; paste both into .env on the production host; restart the application; register the platform webhook URL and the same verif-hash secret in the dashboard. Exit criterion: a live-mode charge initiation returns a provider response other than the 503 PROVIDER_NOT_CONFIGURED guard, and a dashboard-signed webhook passes signature verification while a forged signature is still rejected with 401. Owner: finance manager with operations. Reference: Dev Runbook section 1."));
bodyChildren.push(h2("3.2 RADIUS shared secrets and NAS addresses (P0-2)"));
bodyChildren.push(body("Two laboratory secrets are committed to the repository by design so the lab is reproducible: the platform-side RADIUS_REST_SECRET (checked by the X-RADIUS-SECRET guard on the authorize/accounting endpoints) and the NAS-side secret in infra/freeradius/etc/clients.conf. Both are documented lab values and must be rotated before production, and clients.conf must pin the real NAS addresses instead of the lab loopback. Steps: generate two independent secrets; update .env and the FreeRADIUS site config; replace the lab client block with the real NAS inventory; restart both the application and FreeRADIUS. Exit criterion: the full lab acceptance suite re-runs green against the new secrets from a real NAS address (verify-all.sh section 2), proving the rotated configuration end to end. Owner: network administrator."));
bodyChildren.push(h2("3.3 Signed mobile release build (P0-3)"));
bodyChildren.push(body("The Flutter customer application (approximately 2,600 lines) is complete and its ten API contract groups are verified, but the sandbox has no Flutter SDK so no APK was built. Steps: on a machine with the Flutter SDK, configure the release signing key, point the API base URL at the production host, run flutter build apk --release, and execute the 16-step journey regression against the production API. Exit criterion: the signed APK completes the verified journey end to end, including registration with contact verification, a purchase, wallet top-up and a support ticket. Owner: mobile developer. Reference: Dev Runbook section 3."));
bodyChildren.push(caption(2, "P0 blocker summary"));
bodyChildren.push(makeTable(
  ["ID", "Item", "Owner", "Exit criterion", "Status"],
  [8, 28, 15, 33, 16],
  [
    ["P0-1", "Flutterwave live key + secret hash + webhook registration", "Finance + ops", "Live charge initiation passes the 503 guard; dashboard-signed webhook accepted, forged rejected 401", "Open (external dependency)"],
    ["P0-2", "Rotate RADIUS_REST_SECRET + clients.conf NAS secret; pin real NAS addresses", "Network administrator", "verify-all.sh RADIUS section green against new secrets from a real NAS", "Open"],
    ["P0-3", "Signed APK build + production regression", "Mobile developer", "Signed APK passes the 16-step journey against the production API", "Open (needs Flutter SDK host)"],
  ]
));

// ---- 4. P1 checklist
bodyChildren.push(h1("4. Pre-Go-Live Readiness Checklist (P1)"));
bodyChildren.push(body("The checklist below covers the six operational areas the Technical Architecture Document's Stage 7 (production hardening) demands: security assessment, load testing, backup and restore, monitoring, operational runbooks and production readiness. Items marked Done were verified during the build round and cite the evidence; items marked Open are genuine go-live work. Owners follow the review report's prioritised-action assignments. The checklist is designed to be worked top to bottom: security and data items before network cutover, network and payments before the mobile release, monitoring last so it observes the final configuration."));
bodyChildren.push(h2("4.1 Security and secrets"));
bodyChildren.push(body("The build verified the controls that matter most for an ISP platform: secrets reach the runtime only through environment variables (the payment adapter never hardcodes or logs key material), privileged routes enforce server-side RBAC (a finance manager receives 403 on fup.write while a super administrator succeeds), and every money movement and privileged action writes an audit record with correlation identifiers. What remains is deployment-level hardening."));
bodyChildren.push(caption(3, "Security and secrets checklist"));
bodyChildren.push(makeTable(
  ["#", "Item", "Exit criterion", "Status"],
  [6, 40, 38, 16],
  [
    ["S1", "Secrets injected via environment only", "Verified in build: adapter reads env vars; no key material in code or logs", "Done"],
    ["S2", "Server-side RBAC on privileged routes", "Verified in build: permission checks plus audit() on privileged operations", "Done"],
    ["S3", "HTTPS/TLS termination in front of the app (external reverse proxy / cloud LB)", "Production host serves only HTTPS; HTTP redirects; certificate auto-renewal active", "Open"],
    ["S4", "Rate limiting on public endpoints (auth, webhook, registration)", "Burst limits configured; login brute-force and webhook replay throttled", "Open"],
    ["S5", "Security assessment pass over the deployed stack", "TRD Stage 7 security assessment completed and findings triaged", "Open"],
  ]
));
bodyChildren.push(h2("4.2 Data layer, backups and retention"));
bodyChildren.push(body("Development and the laboratory run on SQLite for reproducibility; the review's capacity analysis presumes PostgreSQL in production, so the datasource migration is a deliberate pre-go-live step rather than an afterthought. The retention question is real: raw RADIUS accounting events accumulate continuously (roughly 144,000 events per day at a full 500-session estate), and the review recommends defining a retention duration now - 90 to 180 days of raw events with aggregated usage kept indefinitely - because the TAD requires raw preservation for reconciliation but specifies no duration."));
bodyChildren.push(caption(4, "Data layer checklist"));
bodyChildren.push(makeTable(
  ["#", "Item", "Exit criterion", "Status"],
  [6, 40, 38, 16],
  [
    ["D1", "Production database engine decision and Prisma datasource port", "PostgreSQL per TAD capacity basis; schema migrated; suites green on the new engine", "Open"],
    ["D2", "Backup schedule with a rehearsed restore", "Nightly backup plus a timed restore rehearsal into a clean environment (TRD Stage 7)", "Open"],
    ["D3", "Accounting retention policy", "Approved duration (recommended 90-180 days raw, aggregates indefinite) implemented as a pruning job", "Open"],
    ["D4", "Migration procedure for production (migrate, not db push)", "Versioned migrations applied by the deploy pipeline; rollback path documented", "Open"],
  ]
));
bodyChildren.push(h2("4.3 AAA and network cutover"));
bodyChildren.push(body("The RADIUS integration is proven against a real FreeRADIUS 3.2.7 with rlm_rest, including attribute sets (Session-Timeout, WISPr and Mikrotik vendor-specific attributes) and the full accounting lifecycle. Cutover work is therefore configuration, not code: real NAS inventory, CoA reachability for policy enforcement, and the gateway capability validation the review scheduled before network integration concludes."));
bodyChildren.push(caption(5, "AAA and network checklist"));
bodyChildren.push(makeTable(
  ["#", "Item", "Exit criterion", "Status"],
  [6, 40, 38, 16],
  [
    ["A1", "Real NAS addresses in clients.conf", "Covered by P0-2 exit", "Open (P0-2)"],
    ["A2", "CoA reachability platform-to-NAS", "CoA speed-change reaches a real NAS and is logged in EnforcementLog with SUCCESS", "Open"],
    ["A3", "OPNsense/MikroTik capability-matrix validation", "Gateway laboratory validation per review action 3, including the CGNAT/overlay management plan", "Open"],
    ["A4", "Interim-Update interval set to 300 s", "NAS configuration matches BR-021/FR-RAD-007; verified by accounting ingestion test L2", "Open"],
  ]
));
bodyChildren.push(h2("4.4 Payments and finance"));
bodyChildren.push(body("The payment pipeline is verified end to end with provider isolation (registry of Flutterwave, Paystack, bank transfer and a simulated provider) and webhook signature verification plus server-side re-verification. Finance closes two review actions before live money moves: settlement reconciliation behaviour and the refund rails decision (F-13), alongside the NGN-only currency declaration the review asked the SRS to make explicit."));
bodyChildren.push(caption(6, "Payments and finance checklist"));
bodyChildren.push(makeTable(
  ["#", "Item", "Exit criterion", "Status"],
  [6, 40, 38, 16],
  [
    ["F1", "Live credentials wired", "Covered by P0-1 exit", "Open (P0-1)"],
    ["F2", "Settlement reconciliation job", "Daily reconciliation of provider settlement versus WalletLedger; mismatch alert path defined (review action 4)", "Open"],
    ["F3", "Refund rails decision recorded (F-13)", "Decision register entry approved; refund path implemented or explicitly deferred", "Open"],
    ["F4", "NGN-only currency declaration", "SRS revision states the currency; product catalogue audit confirms NGN pricing", "Open"],
  ]
));
bodyChildren.push(h2("4.5 Mobile release"));
bodyChildren.push(body("The customer application is feature-complete against the mobile contracts, with registration contact verification, NOW and scheduled purchases, wallet top-up, auto-renewal with the FR-REN-006/009 explanatory copy, usage and FUP status, payment history, promotions and support tickets. Release work is packaging and distribution only."));
bodyChildren.push(caption(7, "Mobile release checklist"));
bodyChildren.push(makeTable(
  ["#", "Item", "Exit criterion", "Status"],
  [6, 40, 38, 16],
  [
    ["M1", "Signed APK / Play listing build", "Covered by P0-3 exit", "Open (P0-3)"],
    ["M2", "Crash and ANR reporting wired", "Crash reporting SDK active in the release build; test event received", "Open"],
    ["M3", "Disclosure text parity", "In-app plan terms match the catalogue terms incl. no-cap disclosure (BR-031) and FUP wording", "Open"],
  ]
));
bodyChildren.push(h2("4.6 Monitoring and operations"));
bodyChildren.push(body("The application already records the operational signals an ISP needs: FUPCounter states, EnforcementLog rows with adapter tags and attempt counts, subscription events, wallet ledger and audit trails. Production work is about wiring those signals to schedules and alerts - the processors runner (renewal scheduler, FUP sweep) must run under a supervisor, and the SMS channel that FUP notifications use at 90 percent and above needs a real provider behind the recorded channel."));
bodyChildren.push(caption(8, "Monitoring and operations checklist"));
bodyChildren.push(makeTable(
  ["#", "Item", "Exit criterion", "Status"],
  [6, 40, 38, 16],
  [
    ["O1", "Processors runner supervised", "Renewal scheduler and FUP sweep run under systemd/supervisor with restart-on-failure", "Open"],
    ["O2", "SMS provider behind the SMS channel", "FUP_90/FUP_100 and renewal-failure notifications delivered by a real provider in a test", "Open"],
    ["O3", "Alerts on operational anomalies", "Alert rules on EnforcementLog FAILED, accounting ingestion lag, reconciliation mismatch", "Open"],
    ["O4", "Post-deploy smoke procedure", "verify-all.sh (or its production subset) executes green on the production host after each deploy", "Open"],
  ]
));

// ---- 5. Load & resilience
bodyChildren.push(h1("5. Load & Resilience Test Plan"));
bodyChildren.push(body("The review's capacity arithmetic gives the test plan its targets: at the stated scale of up to 500 concurrent hotspot sessions with a 300-second Interim-Update interval, steady-state accounting load is about 1.7 events per second (approximately 144,000 events per day), and the pathological restart storm - every hotspot user reconnecting after a site power cut - produces roughly 1.7 authentication requests per second if reconnects spread over five minutes. The genuinely load-bearing variables are therefore burst tolerance, queue backpressure and accounting retention growth, not raw transaction volume. The five scenarios below exercise exactly those variables. The numeric acceptance targets become binding once the provisional NFR values (response time, availability, RPO/RTO - finding F-08) are approved, which the review correctly identifies as the Stage 7 gate; until then the values in the table are the proposed working targets."));
bodyChildren.push(caption(9, "Load and resilience scenarios"));
bodyChildren.push(makeTable(
  ["ID", "Scenario", "Method", "Acceptance (proposed)"],
  [8, 26, 36, 30],
  [
    ["L1", "Authentication restart storm", "500 sessions reconnect over 5 minutes against the production AAA path", "p95 authorize under 200 ms; zero unexplained Access-Rejects"],
    ["L2", "Accounting ingestion", "1.7 events/s sustained for 24 h incl. interim duplicates", "No lag growth; dedup idempotent; gigaword assembly correct"],
    ["L3", "Webhook concurrency", "50 concurrent provider webhooks with duplicated references", "All duplicates idempotently deduped; zero double credits"],
    ["L4", "FUP sweep at scale", "evaluateFup over 500 active subscriptions with policies", "Sweep completes within its schedule; notifications deduped per level/period"],
    ["L5", "Notification burst backpressure", "Simultaneous threshold crossings across the estate", "No lost notifications; queue drains without error escalation"],
  ]
));
bodyChildren.push(body("All five scenarios were implemented as repeatable scripts (scripts/dev/load/) and executed at laboratory scale on 2026-11-17 - 38 of 38 checks passed. L1 ran at the production reconnect pacing (500 auths over 5 minutes) and measured a valid-reconnect p95 of 17.6 ms against the 200 ms working target with zero unexplained rejects; L2 sustained 1.7 accounting events per second with duplicate-interim idempotency, exact gigaword assembly and flat latency; L3 raced 50 simultaneous settlements of one reference (exactly one credit, 49 idempotent no-ops) under a 50-webhook forged flood; L4 swept 500 subscriptions in 4.6 seconds with an exact notification matrix; L5 crossed 50 thresholds concurrently with duplicate schedulers racing and lost nothing. The execution also caught four real defects - a sweep that silently capped at 200 subscriptions, CoA commands re-fired every sweep to already-restricted users, a RESTRICTED state that regressed on re-evaluation, and a settlement race that answered 500 instead of an idempotent no-op - all fixed and regression-proven against the full verification baseline. Results are recorded in verification evidence section 6; the binding NFR sign-off (F-08) and the full 24-hour L2 soak remain pre-go-live work.", { after: 160 }));

// ---- 6. Cutover runbook
bodyChildren.push(h1("6. Go-Live Cutover Runbook"));
bodyChildren.push(body("Execute the cut-over in the order below in a single maintenance window; every step has a verification gate and must not be skipped forward. Steps 1 and 2 prepare the ground, steps 3 to 6 move the stack, step 7 is the smoke gate, and steps 8 and 9 open the service and watch it. The Dev Runbook sections referenced provide the command-level detail for each step."));
bodyChildren.push(caption(10, "Cutover sequence"));
bodyChildren.push(makeTable(
  ["Step", "Action", "Verification gate"],
  [10, 48, 42],
  [
    ["1", "Rotate and paste secrets: RADIUS secrets (P0-2), Flutterwave key + hash (P0-1), production .env complete", "Secret files in place; no lab values remain (grep check)"],
    ["2", "Database: migrate schema on the production engine (D1), take baseline backup (D2)", "Migration log clean; backup restore rehearsal passed"],
    ["3", "Deploy application behind TLS (S3), start processors runner under supervisor (O1)", "Health endpoint 200; runner processes supervised"],
    ["4", "Deploy FreeRADIUS production config: rotated secret, real NAS addresses, rlm_rest target", "Config test mode clean; service starts"],
    ["5", "Register NAS devices and verify CoA path (A2)", "CoA speed-change logged SUCCESS from a real NAS"],
    ["6", "Register Flutterwave webhook URL + verif-hash secret in dashboard", "Dashboard-signed test webhook accepted; forged rejected 401"],
    ["7", "Smoke gate: verify-all.sh production subset + real voucher purchase + one test NAS session authenticated", "All smoke checks green; first real accounting row written"],
    ["8", "Release the signed mobile build (M1) and announce service", "Store listing live; 16-step journey passes against production"],
    ["9", "24-hour watch: accounting ingestion, enforcement logs, payment reconciliation, alert channels", "Day-1 report circulated; no unresolved P0/P1 alerts"],
  ]
));

// ---- 7. Rollback & incident
bodyChildren.push(h1("7. Rollback & Incident Response"));
bodyChildren.push(body("Rollback is defined per layer because the failure modes differ. Application defects roll back by redeploying the previous build (migrations are additive; the Prisma migration history supports stepping back). AAA failures roll back by restoring the previous clients.conf and site configuration and restarting FreeRADIUS - authentication for every online customer stops during a RADIUS outage, which is the single-server availability trade-off the review acknowledged, so the AAA rollback is the most time-critical procedure and must be rehearsed. Payment anomalies do not roll back code; they pause the affected provider in the registry and rely on the reconciliation job to quantify exposure. Declare rollback when any trigger in the table fires; otherwise prefer forward fixes, using the audit correlation identifiers to trace incidents across wallet, subscription and enforcement records."));
bodyChildren.push(caption(11, "Rollback triggers and immediate actions"));
bodyChildren.push(makeTable(
  ["Trigger", "Immediate action"],
  [44, 56],
  [
    ["Authentication failure rate above 5% over 10 minutes", "Roll back AAA config (previous clients.conf/site); re-run verify-all.sh RADIUS section"],
    ["Payment reconciliation mismatch or duplicate credits", "Pause provider in registry; freeze payouts; reconcile from WalletLedger + webhook log"],
    ["Accounting ingestion lag exceeding one interim interval", "Scale DB resources; verify dedup job; if persistent, shed NAS load to secondary"],
    ["Enforcement stuck in RESTRICTED after cycle reset", "Trigger evaluateFup re-evaluation (RESTORED path); inspect EnforcementLog FAILED rows per FR-FUP-014"],
  ]
));

// ---- 8. Sign-off & gates
bodyChildren.push(h1("8. Sign-off Matrix & Standing Decision Gates"));
bodyChildren.push(body("Go-live requires five signatures against the evidence named below; the signatories are the owners the review report already assigned. Three decision gates stand after go-live and must not be silently closed: the Stage 3 agent-commerce gate (theme A decisions 1-3) keeps agent buying and selling suspended until the project owner approves the commercial model - the implementation is present and RBAC-scoped; Stage 8 advertising remains deferred, and the next BRD revision should add the missing acceptance criterion for BR-042 suggested in the review (advertiser access cannot reach subscriber credentials or wallet records); and the FUP default parameters are scheduled for review three months after launch with real consumption data, as the review recommended."));
bodyChildren.push(caption(12, "Sign-off matrix"));
bodyChildren.push(makeTable(
  ["Area", "Sign-off owner", "Evidence base"],
  [30, 24, 46],
  [
    ["AAA and network", "Network administrator", "RADIUS lab acceptance 8/8; rotated secrets; CoA validation A2"],
    ["Payments and finance", "Finance manager", "Payments suite 10/10; live key wired (P0-1); reconciliation job F2"],
    ["Mobile application", "Mobile developer", "Signed APK 16-step journey (P0-3)"],
    ["Platform and delivery", "Delivery lead", "verify-all.sh green on production; BR matrix 39/42 Verified"],
    ["Business gates and NFR", "Project owner", "NFR/RPO-RTO approval (F-08); Stage 3/8 gate decisions"],
  ]
));
bodyChildren.push(body("With the P0 items closed, the P1 checklist worked and the five signatures collected, the platform exits Stage 7 with its definition of done satisfied and enters supported operation under the standing gates.", { after: 200 }));

// ================================================================ ASSEMBLY
const pgSize = { width: 11906, height: 16838 };
const pgMargin = { top: 1440, bottom: 1440, left: 1701, right: 1417 };
const pageFooter = () => new Footer({
  children: [new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "808080", font: FONT })],
  })],
});
const docHeader = new Header({
  children: [new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ text: "Heedfx ISP - Production Readiness & Go-Live Plan", size: 18, color: "808080", font: FONT })],
  })],
});

const doc = new Document({
  styles: {
    default: {
      document: { run: { font: FONT, size: 24, color: "000000" }, paragraph: { spacing: { line: 312 } } },
      heading1: { run: { font: HFONT, size: 32, bold: true, color: PAL.primary }, paragraph: { spacing: { before: 360, after: 160, line: 312 }, outlineLevel: 0 } },
      heading2: { run: { font: HFONT, size: 28, bold: true, color: PAL.primary }, paragraph: { spacing: { before: 260, after: 120, line: 312 }, outlineLevel: 1 } },
    },
  },
  sections: [
    { // Section 1: cover — margin 0, no footer/header
      properties: { page: { size: pgSize, margin: { top: 0, bottom: 0, left: 0, right: 0 } } },
      children: buildCoverR1({
        title: "Production Readiness & Go-Live Plan",
        subtitle: "Stage 7 hardening checklist for the Heedfx ISP subscriber platform",
        englishLabel: "HEEDFX ISP",
        metaLines: [
          "Document: HFX-ISP-OPS-001 v1.0",
          "Basis: BRD v2.3 / SRS v1.0 / TAD v1.0 / UI-UX v1.0 and the requirements review",
          "Prepared by: Delivery team - 2026-11-17",
          "Classification: Internal",
        ],
        footerLeft: "Heedfx ISP", footerRight: "November 2026",
        palette: PAL,
      }),
    },
    { // Section 2: front matter — TOC, Roman numerals
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN } },
      },
      footers: { default: pageFooter() },
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER, spacing: { before: 480, after: 360 },
          children: [new TextRun({ text: "Table of Contents", bold: true, size: 32, font: HFONT, color: PAL.primary })],
        }),
        new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
        new Paragraph({
          spacing: { before: 200 },
          children: [new TextRun({
            text: "Note: This Table of Contents is generated via field codes. To ensure page number accuracy after editing, please right-click the TOC and select \"Update Field.\"",
            italics: true, size: 18, color: "888888", font: FONT,
          })],
        }),
        // No trailing PageBreak: the body section break provides the paging (avoids blank page)
      ],
    },
    { // Section 3: body — Arabic from 1
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } },
      },
      headers: { default: docHeader },
      footers: { default: pageFooter() },
      children: bodyChildren,
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync("/home/z/my-project/download/Heedfx_ISP_Production_Readiness_GoLive_Plan.docx", buf);
  console.log("saved docx:", buf.length, "bytes");
});
