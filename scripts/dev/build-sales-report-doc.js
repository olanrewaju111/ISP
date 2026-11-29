// Heedfx ISP — Sales Reporting Specification (docx)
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

// ---------------------------------------------------------------- cover title layout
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
  const charWidth = (pt) => pt * 11;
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
const c = [];

// ------------------------------------------------ 1. Executive summary
c.push(h1("1. Executive Summary"));
c.push(body("This specification turns the BRD's reporting clause (section 18: management reports covering customers, revenue, agents, voucher inventory, payments, wallet balances, promotions and reconciliation) into a concrete, role-by-role design for the sales domain. It answers one question from four perspectives: how does each role see, filter, drill into and export sales? The four roles are the agent (the seller in the field), the agent manager (the wholesale channel owner), the marketing manager (the demand and promotions owner) and the finance manager (the money owner). Each chapter below is a self-contained report specification: audience and access scope, KPI header, report sections with column-level detail, calculation formulas, and the API contract behind it."));
c.push(body("On this platform a sale is not one table but five distinct money and volume streams: agent voucher retail sales, customer subscription purchases, subscription renewals, wallet funding (cash in, not revenue), and agent wholesale purchases (cash out to inventory). All five are already captured transactionally with snapshot pricing (FR-VCH-008, FR-PRD-008) and an append-only, idempotent ledger (FR-WAL-003/005, FR-PAY-004) - the reporting layer therefore reads committed records only and never recomputes money. The verification suites prove the invariants the reports rely on: the 25-check implemented-rules suite (voucher lifecycle, wallet atomicity, renewal idempotency) and the load scenarios (38/38 PASS) including a 50-way settlement race that credited a wallet exactly once."));
c.push(body("Everything in chapters 3 to 6 is grounded in the implemented data model and the existing reporting endpoint (GET /api/reports), which already aggregates usage, funding, margins and payment status. The specification marks precisely what exists today, what each role gains in the three delivery phases of chapter 8, and which columns depend on the Stage 3 agent-commerce gate (BRD decisions 1-3: agent purchase funding methods, retail pricing controls, unsold-stock return rules). Requirement IDs from the SRS, BRD and UI-UX specification are cited throughout; chapter 9 maps every cited requirement to the chapter that realises it."));
c.push(caption(1, "The four role views at a glance"));
c.push(makeTable(
  ["Role", "Platform scope (RBAC)", "Core question the report answers", "Primary report objects"],
  [16, 24, 30, 30],
  [
    ["Agent", "agent-portal only (own data)", "What did I buy, sell, earn and still hold?", "Purchases, sales, unsold stock, redemptions, gross revenue and margin, transaction history (UI-UX 5.7)"],
    ["Agent Manager", "dashboard, agents, vouchers, reports (scoped team)", "How is my agent network performing against stock, sales and margin?", "Agent league table, region roll-up, stock health, commission accrual"],
    ["Marketing Manager", "dashboard, products, promotions, reports", "Which products, channels and promotions convert and grow revenue?", "Revenue mix, channel attribution, promotion performance, acquisition and retention"],
    ["Finance Manager", "dashboard, finance, reports, audit", "Is the money real, reconciled and correctly recognised?", "Revenue recognition, funding, payment funnel, wallet liabilities, reconciliation exceptions"],
  ]
));

// ------------------------------------------------ 2. Foundations
c.push(h1("2. Sales Data Model and Reporting Foundations"));
c.push(h2("2.1 What Counts as a Sale"));
c.push(body("The reporting layer treats five streams as sales-domain events, each anchored to its own committed source records. Keeping the streams separate is a deliberate correctness decision: wallet funding is cash movement and must never be reported as revenue; agent voucher sales are channel sales whose cash settlement in v1 happens off-platform until the Stage 3 funding decision lands; promotional and complimentary subscriptions are zero-revenue volume that nonetheless matters to marketing. Every stream carries a price snapshot at the moment of commitment, so historical reports never change when a price list changes."));
c.push(caption(2, "Sale streams, source records and recognition timestamps"));
c.push(makeTable(
  ["Stream", "Source records", "Recognition timestamp", "Value fields (all kobo unless noted)"],
  [20, 30, 20, 30],
  [
    ["Agent voucher retail sale", "Voucher (status SOLD or REDEEMED) + VoucherTransaction type SOLD_TO_CUSTOMER (FR-VCH-009)", "Voucher.soldAt", "Voucher.retailPrice (revenue side), Voucher.wholesaleCost (cost side), Voucher.soldToAccount (buyer link)"],
    ["Subscription purchase", "Subscription with source WALLET / PAYMENT / VOUCHER / PROMOTION / COMPLIMENTARY / ADMIN_GRANT", "Subscription.purchaseTime (distinct from activation, FR-SUB-016)", "Subscription.priceAtPurchase (snapshot, FR-PRD-008); promoDataMb for zero-revenue volume"],
    ["Subscription renewal", "WalletLedger type RENEWAL + Subscription.lastRenewalAt (BR-009, FR-SUB-008)", "WalletLedger.createdAt", "WalletLedger.amount (atomic full-or-nothing debit, FR-WAL-009)"],
    ["Wallet funding (cash in)", "WalletLedger type FUNDING + Payment purpose WALLET_FUNDING (FR-WAL-004)", "Payment.confirmedAt / ledger createdAt", "WalletLedger.amount; Payment.provider, Payment.reference"],
    ["Agent wholesale purchase", "VoucherTransaction type PURCHASED_BY_AGENT + Agent.monthlySpendKobo (FR-VCH-005/006, BR-012)", "VoucherTransaction.createdAt", "Voucher.wholesaleCost x units (inventory transfer is atomic, FR-VCH-007)"],
    ["Refund / reversal", "WalletLedger types REFUND, REVERSAL; Payment status REFUNDED / REVERSED (FR-PAY-005/008)", "WalletLedger.createdAt", "WalletLedger.amount (negative contribution to net revenue)"],
    ["Promotional grant (volume)", "Subscription source PROMOTION / COMPLIMENTARY + PromotionalEntitlement (BR-017)", "Subscription.purchaseTime", "promoDataMb, promoDataUsedMb - reported as volume, excluded from money"],
  ]
));
c.push(h2("2.2 Money, Identity and Recognition Rules"));
c.push(body("Four platform-wide rules make the reports trustworthy without a reconciliation layer of their own. First, all money is an integer number of kobo in NGN only; reports render naira with thousands separators and never round in aggregation. Second, every ledger row and payment carries a unique reference (FR-WAL-005, FR-PAY-004) and duplicate deliveries are idempotently deduplicated - the load scenario L3 proved 49 racing duplicate confirms of one reference produce exactly one credit. Third, the ledger is append-only: corrections appear as REFUND, REVERSAL or ADJUSTMENT rows, never edits, so any historical report can be replayed. Fourth, per-wallet balances equal the sum of their ledger rows at all times (the zero-drift invariant asserted by every verification run); finance reports can therefore quote liability figures straight from Wallet.balance."));
c.push(body("Recognition follows the commit-time convention fixed in table 2: a voucher sale counts when soldAt is stamped, a subscription counts at purchaseTime even when activation is scheduled for later (scheduled purchases are reported as booked, not yet activated, using status SCHEDULED), a renewal counts when the RENEWAL debit commits, and funding counts at provider confirmation. The one deliberate exception is agent voucher cash: in v1 the retail price is recorded at sale but settlement stays with the agent until the Stage 3 agent-balance decision, so finance reports show channel-recorded sales and platform-collected revenue as two separate figures that reconcile only after the gate closes."));
c.push(h2("2.3 Reporting Periods and Time Zones"));
c.push(body("Report periods are anchored to the Africa/Lagos business calendar: a report day is midnight to midnight Lagos time, weeks start Monday, and months are calendar months. Every report accepts from/to bounds (inclusive) with a default of the current month to date, plus quick presets (today, yesterday, last 7 days, last 30 days, month to date, year to date). Long-window aggregations use the ledger createdAt timestamp, not the business-date columns, so funding, renewals and adjustments share one clock; only the sales streams use their semantic stamps (soldAt, purchaseTime) as table 2 fixes. Month keys are formatted YYYY-MM and match the periodKey convention already used by the FUP counters, which keeps cross-domain joins (sales versus FUP throttling) trivial."));
c.push(h2("2.4 Shared Report Infrastructure"));
c.push(body("All four role views share one reporting infrastructure per UI-UX section 4.15: relevant filters, date ranges, export permissions and drill-down. Concretely that means (a) a common query envelope with role-scoped row filters applied server-side before aggregation (FR-IAM-007: hiding a screen is not authorisation), (b) a reports.view permission gate on every endpoint plus an audit entry per exported file (BR-040), (c) CSV export for every tabular section and PDF for KPI snapshots, and (d) drill-down navigation where every KPI card links to the filtered detail list behind it - the pattern the UI-UX specification mandates for dashboard cards. Aggregation is performed with SQL groupBy queries against the indexed columns the schema already ships (ownerAgentId, status, source, type, createdAt), keeping p95 well under the 200 ms working target the load plan established for interactive endpoints."));

// ------------------------------------------------ 3. Agent
c.push(h1("3. Role View 1 - Agent Sales Report"));
c.push(h2("3.1 Audience, Scope and Gate Status"));
c.push(body("The agent report serves the AGENT role inside the agent application (agent-portal module in the RBAC map; the only module the role can see). Row scope is hard server-side: an agent sees only vouchers and transactions whose ownerAgentId is his own, satisfying FR-AGT-005 and BR-016. The report is mobile-first per the UI-UX design objectives for application 2. Commerce behind the numbers is live in the lab (purchase-before-resale BR-012, atomic transfer FR-VCH-007, distinct sale and redemption FR-VCH-009 are all implemented and verified), but rollout to real trade is gated to Stage 3 by the review decision register; the report itself is gate-neutral and is safe to build now because it only reads committed records."));
c.push(h2("3.2 KPI Header"));
c.push(body("The report opens with the eight KPI cards the UI-UX agent dashboard specifies (section 5.3). Each card links to the filtered section behind it. The figures in the table below use the agent's own rows only, bounded by the report's date range except where a card is explicitly a snapshot (stock cards are always current-state)."));
c.push(caption(3, "Agent KPI header - definitions and formulas"));
c.push(makeTable(
  ["KPI card", "Definition / formula", "Source fields", "Drill-down"],
  [20, 34, 24, 22],
  [
    ["Available stock", "count of vouchers status AVAILABLE or PURCHASED (unsold, agent-owned), current snapshot", "Voucher.status, ownerAgentId", "My Inventory, filtered unsold"],
    ["Wholesale purchases", "sum of wholesaleCost over PURCHASED_BY_AGENT transactions in range", "VoucherTransaction.type, createdAt; Voucher.wholesaleCost", "Purchases section"],
    ["Vouchers sold", "count of vouchers with soldAt in range", "Voucher.soldAt", "Sales section"],
    ["Vouchers redeemed", "count of agent-sold vouchers with redeemedAt in range", "Voucher.redeemedAt", "Redemption status section"],
    ["Gross sales", "sum retailPrice over vouchers soldAt in range", "Voucher.retailPrice", "Sales section"],
    ["Gross margin", "sum (retailPrice - wholesaleCost) over vouchers sold in range - exact per-unit snapshot", "Voucher.retailPrice, Voucher.wholesaleCost", "Margin by batch"],
    ["Recent transactions", "last 10 VoucherTransaction rows, any type", "VoucherTransaction", "Transactions section"],
    ["Account status", "Agent.status + remaining purchase limit = purchaseLimitKobo - monthlySpendKobo", "Agent.status, purchaseLimitKobo, monthlySpendKobo", "Profile"],
  ]
));
c.push(body("Two cards replace current approximations. The gross-margin card today derives from an average unit cost in the central reports endpoint; the specification replaces that with the exact per-unit snapshot formula above, which is strictly more correct because every voucher carries its own wholesaleCost frozen at generation (FR-VCH-008). The account-status card surfaces the FR-AGT-007 configurable purchase limit as a visible remaining-budget figure, so agents learn their ceiling before a purchase is rejected rather than after.", { after: 160 }));
c.push(h2("3.3 Report Sections and Columns"));
c.push(body("The body of the report implements the seven sections the UI-UX agent report list mandates (section 5.7): purchases, sales, unsold stock, redemption status, gross revenue, gross margin and transaction history. Each section is one table with the columns below, its own date-range filter and a CSV export action; every row drills into the underlying voucher or transaction record."));
c.push(caption(4, "Agent report sections - column specifications"));
c.push(makeTable(
  ["Section (UI-UX 5.7)", "Columns", "Filter dimensions", "Notes"],
  [20, 40, 20, 20],
  [
    ["Purchases", "Date, batch, product, units, unit wholesale cost, total cost, transaction reference", "Date range, product, batch", "One row per PURCHASED_BY_AGENT transaction; totals footer"],
    ["Sales", "Sale date, voucher code (masked), product, batch, retail price, unit margin, buyer account (optional, FR-VCH-009)", "Date range, product, batch, buyer", "Sale is stamped by soldAt; redemption is a separate event and never appears here"],
    ["Unsold stock", "Batch, product, units unsold, unit cost, cost value at risk, expiry date, ageing bucket", "Product, batch, ageing bucket, expiry window", "Ageing buckets: 0-30, 31-60, 61-90, 90+ days; expiry risk flags stock expiring within 30 days"],
    ["Redemption status", "Period, sold units, redeemed units, redemption rate %, unredeemed (still valid), expired before redemption", "Date range, product", "BR-015 guarantees a redeemed unit cannot double-count; the rate can therefore never exceed 100%"],
    ["Gross revenue", "Period (day/week/month), units sold, gross sales, refunds (n/a in v1), net gross revenue", "Date range, product", "Rendered in naira; period granularity selector"],
    ["Gross margin", "Period, units sold, cost of goods (exact snapshots), gross margin, margin %, margin per unit", "Date range, product, batch", "Margin % = margin / gross sales; margin per unit = margin / units"],
    ["Transaction history", "Timestamp, type (GENERATED / PURCHASED_BY_AGENT / SOLD_TO_CUSTOMER / REDEEMED / REVOKED / EXPIRED / RETURNED), voucher code (masked), actor, note", "Type, date range, actor", "Read-only audit view of VoucherTransaction (FR-VCH-012, FR-AGT-008)"],
  ]
));
c.push(h2("3.4 Calculations and Edge Cases"));
c.push(body("All agent metrics come from four exact quantities per voucher: wholesaleCost, retailPrice, soldAt and redeemedAt. Gross margin is the sum of per-unit retail minus wholesale over sold units - no averaging, because the cost snapshot travels with the voucher. Sell-through rate is units sold divided by units purchased per batch; redemption rate is units redeemed divided by units sold. Stock value at risk sums wholesaleCost over unsold units whose expiresAt falls inside a selectable window. Two edge cases are pinned down: a voucher revoked before sale (REVOKED) leaves both stock and margin figures and is reported only in transaction history; a RETURNED unit (unsold-stock return, configurable after business approval per FR-VCH-014) is excluded from sell-through denominators once the Stage 3 decision activates that path. Buyer identity (soldToAccount) renders as the account number only, never the customer name or phone, honouring BR-041 data minimisation for a field role."));
c.push(h2("3.5 API Contract"));
c.push(body("The report reads one endpoint: GET /api/reports/agent?from&to&groupBy=day|week|month, authorised by the agent.portal permission and hard-scoped to the authenticated user's linked agent (the scoping the agent portal already enforces when it resolves the agent for the session). The response envelope follows the platform convention { ok: true, data: { kpis, purchases, sales, stock, redemption, revenue, margin, transactions } } where each section is a row array with the columns of table 4 and a totals object. KPI snapshots are cached for 60 seconds; all money fields are kobo integers and the client renders naira. Export: the same endpoint accepts format=csv per section, and the export action writes an audit entry (BR-040). This endpoint is additive to the existing GET /api/agents inventory payload that powers today's stock cards, which remains for the purchase and sell dialogs."));

// ------------------------------------------------ 4. Agent manager
c.push(h1("4. Role View 2 - Agent Manager Sales Report"));
c.push(h2("4.1 Audience and Scope"));
c.push(body("The agent manager owns the wholesale channel: onboarding, inventory allocation and performance (FR-AGT-001/006). RBAC grants the AGENT_MANAGER role the dashboard, agents, vouchers and reports modules with agents.read/write, vouchers.read/generate and reports.view permissions. The controlling concept is the authorised scope: FR-AGT-006 limits a manager to agents within his or her region (the Agent.region field), and every aggregation in this chapter filters to that scope before any number is computed - the same server-side scoping rule the platform applies everywhere (FR-IAM-007). A manager of two regions sees two scope rows and can drill into either but never into another manager's region."));
c.push(h2("4.2 KPI Header and Agent League Table"));
c.push(body("The KPI header rolls the agent KPIs up to team level: total stock in hand, team wholesale purchases, team units sold, team gross sales and margin (exact snapshots summed across agents), average sell-through, and agent health counts (active, pending, suspended, terminated - the FR-AGT-003 state model). The centrepiece is the agent league table, which is the reportable form of the agent list the UI-UX management screens already specify (section 4.9: agent ID, name, contact, location, status, current inventory, sales, gross margin) extended with the derived performance columns below."));
c.push(caption(5, "Agent league table - columns and formulas"));
c.push(makeTable(
  ["Column", "Definition / formula", "Source"],
  [24, 46, 30],
  [
    ["Agent (ID, name, region, status)", "Identity block; status uses the FR-AGT-003 state model", "Agent.code, businessName, region, status"],
    ["Stock in hand", "count of unsold agent-owned vouchers, snapshot", "Voucher (status AVAILABLE/PURCHASED, ownerAgentId)"],
    ["Units purchased / sold (range)", "counts per PURCHASED_BY_AGENT and soldAt in range", "VoucherTransaction, Voucher.soldAt"],
    ["Gross sales", "sum retailPrice over soldAt in range", "Voucher.retailPrice"],
    ["Gross margin / margin %", "sum (retailPrice - wholesaleCost); margin % = margin / gross sales", "Exact per-unit snapshots"],
    ["Sell-through %", "units sold / units purchased in range", "Derived"],
    ["Redemption rate %", "units redeemed / units sold (team funnel health)", "Voucher.redeemedAt"],
    ["Stock ageing risk", "units unsold with expiresAt within 30 days", "Voucher.expiresAt"],
    ["30-day trend", "sold-units delta versus the previous equal-length window, rendered as an arrow with percentage", "Derived"],
  ]
));
c.push(body("The league table supports sorting on every numeric column, a region filter within the manager's scope, and the date-range presets of section 2.3. Rows drill into the agent detail report, which mirrors the UI-UX detail tabs (profile, inventory, wholesale purchases, voucher sales, redemptions, financial transactions, performance, activity) and is exactly the chapter 3 agent report rendered for another agent, so there is one implementation of every sales metric for both roles.", { after: 160 }));
c.push(h2("4.3 Stock Health and Exception Views"));
c.push(body("Three exception lists turn the league table into daily management action. Stuck stock lists agents whose purchased units have zero sales for 14 consecutive days while holding more than 20 unsold vouchers - the early signal of a struggling seller. Expiry exposure lists, per agent, the cost value of stock expiring within 30 days (the review's recommendation to start with no unsold-voucher returns makes this the loss column; FR-VCH-014 keeps returns configurable later). Inactive-seller lists suspended or terminated agents still holding stock, because FR-AGT-003 transitions must trigger an inventory disposition decision that the report makes visible instead of silent. Each list row links to the agent detail report with the offending rows pre-filtered."));
c.push(h2("4.4 Commission Accrual and Targets"));
c.push(body("The Agent model already carries commissionRate (default 10 percent) and the review's theme-A analysis recommends paying commission on margin; the report therefore shows a commission accrual column computed as commissionRate x gross margin for the period, explicitly labelled as an accrual for review, not a payable - payout execution stays out of scope until the Stage 3 funding decision defines the settlement rail. Target tracking is specified as a phase-3 addition: a per-agent monthly sales target (units and naira) stored alongside the agent, rendering achieved-versus-target percentages in the league table; until targets are seeded the column renders an em-dash rather than a zero, so an unset target is never mistaken for a missed one."));
c.push(h2("4.5 API Contract"));
c.push(body("One endpoint backs the chapter: GET /api/reports/agents?from&to&region, authorised by reports.view plus agents.read, with the server resolving the caller's authorised regions (never trusting a client-region parameter that exceeds them). The response returns { kpis, leagueTable[], exceptions: { stuckStock[], expiryExposure[], inactiveSellers[] }, commissionAccrual } in the standard envelope, each league row carrying the agent id for drill-down to /api/reports/agent scoped on behalf of the manager. CSV export covers the league table and each exception list. Aggregations run as two grouped queries (vouchers by ownerAgentId and status, transactions by agentId and type) plus a ledger-free margin roll-up - the shape the existing GET /api/reports agentMargins block already demonstrates, upgraded to exact per-unit margins."));

// ------------------------------------------------ 5. Marketing
c.push(h1("5. Role View 3 - Marketing Manager Sales Report"));
c.push(h2("5.1 Audience and Scope"));
c.push(body("The marketing manager owns demand: the catalogue, promotions and the growth story (FR-PRO-001 grants promotion configuration within permissions; the role holds products.read/write, promotions.read/write and reports.view). The report answers the marketing dashboard's promise (UI-UX section: active promotions, promotional allocations, redemption rates, campaign performance, customer acquisition and retention indicators) with sales figures attached: which products sell, through which acquisition channel, at what price points, and what the promotion programme costs and returns. Customer PII is out of scope for this role: the report works on aggregates and anonymised cohort IDs, honouring BR-041."));
c.push(h2("5.2 KPI Header"));
c.push(caption(6, "Marketing KPI header - definitions and formulas"));
c.push(makeTable(
  ["KPI card", "Definition / formula", "Source fields", "Drill-down"],
  [22, 34, 22, 22],
  [
    ["Revenue (period)", "sum priceAtPurchase over subscription purchases in range (paid sources only)", "Subscription.priceAtPurchase, source", "Revenue by product"],
    ["Units sold (period)", "count of subscription purchases in range, paid and free separated", "Subscription.purchaseTime, source", "Sales list"],
    ["New customers", "count of customer accounts created in range with at least one purchase", "Customer.createdAt, CustomerAccount", "Acquisition funnel"],
    ["Active promotions", "count of promotions status ACTIVE today", "Promotion.status", "Promotion performance"],
    ["Promo allocations granted", "count + sum of entitlement units granted in range (zero-revenue volume)", "PromotionalEntitlement, Subscription.promoDataMb", "Promotion detail"],
    ["Promo redemption rate", "entitlements with consumed volume / entitlements granted", "PromotionalEntitlement, promoDataUsedMb", "Promotion detail"],
    ["Auto-renew penetration", "share of ACTIVE subscriptions with autoRenew true (BR-009)", "Subscription.autoRenew", "Renewal report"],
    ["Churn indicator", "subscriptions expiring in window without a renewal or successor purchase", "Subscription.expiryTime, status", "Retention list"],
  ]
));
c.push(h2("5.3 Revenue Mix and Channel Attribution"));
c.push(body("The first report section breaks revenue and units along three axes, each a grouped table with a period selector. By product and category: sum of priceAtPurchase grouped by product and its category (FIXED_DATA, UNLIMITED, SPEED_RATED, HYBRID, TIME_BASED, PROMOTIONAL, COMPLIMENTARY), which shows not just which plans sell but which price points carry the book. By acquisition channel: the Subscription.source enumeration is the attribution truth - WALLET (self-service funded), PAYMENT (provider checkout), VOUCHER (agent-sold codes), PROMOTION, COMPLIMENTARY and ADMIN_GRANT - and the report renders units and revenue per source, making the agent channel's contribution to new bookings directly comparable with the digital channels. By geography: purchases joined to Customer.area (the Lagos areas the customer model already indexes: Lekki, Ikeja, Surulere and so on) to expose where demand concentrates. Scheduled purchases are shown as booked volume with a scheduled-activation date column (FR-SUB-004/005) so marketing can see forward demand that has not yet consumed inventory."));
c.push(h2("5.4 Promotion Performance"));
c.push(body("Each promotion gets a performance row computed from the structures BR-017/018/019 guarantee: entitlements are separate from paid balances, non-duplicable and non-cashable, so promotion metrics are volume metrics and never contaminate the money columns. Per promotion the report shows: status and window (FR-PRO-005 validity), eligibility rule summary, entitlements granted, unique customers reached, entitlement redemption rate (entitlements with consumed promo data over granted), promo data consumed in GB (promoDataUsedMb), estimated foregone revenue (granted units x list retail price, labelled as an estimate), and the FUP treatment flag - whether the promotion counts toward fair-usage via the per-policy promoDataCountsTowardFup knob (FR-FUP-015), because that materially changes how heavy a promo customer consumes. The estimated foregone-revenue figure deliberately uses list price, not discounted price, and is annotated as directional; the zero-revenue principle means it never nets against real revenue anywhere in the platform."));
c.push(h2("5.5 Acquisition, Retention and Trends"));
c.push(body("The acquisition view is a funnel: accounts created, accounts that funded a wallet or bought a voucher, accounts with a first subscription purchase, each with conversion percentages and median time between steps. The retention view reports the renewal rate of expiring subscriptions (renewed versus expired per BR-009 renewal behaviour, including the FR-REN-006 full-or-nothing rule that keeps a failed renewal from ever reporting as partial revenue) and the churn indicator from the KPI header. A monthly trend chart of revenue and units over the trailing 12 months closes the section - the same 180-day funding trend the central reports endpoint already computes, extended to purchases. All three views share the promotion and channel filters so a cohort question like how do voucher-channel customers renew can be answered without a data export."));
c.push(h2("5.6 API Contract"));
c.push(body("GET /api/reports/marketing?from&to&source&category&area, authorised by reports.view (marketing-specific fields additionally require promotions.read). Response sections: { kpis, revenueByProduct[], channelMix[], geoMix[], promotions[], funnel, retention, trend[] }. The endpoint reuses the existing central aggregation queries (subsBySource, usageByProduct, customersByArea, fundingByMonth) and adds the promotion roll-up over PromotionalEntitlement plus the funnel queries. Everything is aggregate-only: no endpoint in this chapter returns a customer-identifying row, and CSV exports of the funnel carry cohort counts only."));

// ------------------------------------------------ 6. Finance
c.push(h1("6. Role View 4 - Finance Manager Sales Report"));
c.push(h2("6.1 Audience and Scope"));
c.push(body("The finance manager owns the money truth: the role holds finance.read, finance.fund, finance.confirm, reports.view and audit.view (modules dashboard, finance, reports, audit), and the acceptance criteria it serves are AC-035 (finance can reconcile transactions) and AC-036 (management can access operational and financial reports). The finance report presents the same sale streams as the other chapters but answers money questions: what cash arrived, what revenue was recognised, what the platform owes wallet holders, what the agent channel holds as inventory value, and where internal and provider records disagree (FR-PAY-007). Every figure in this chapter is ledger-derived and replayable, per the append-only rules of section 2.2."));
c.push(h2("6.2 KPI Header"));
c.push(caption(7, "Finance KPI header - definitions and formulas"));
c.push(makeTable(
  ["KPI card", "Definition / formula", "Source fields", "Drill-down"],
  [22, 34, 22, 22],
  [
    ["Wallet funding (period)", "sum FUNDING credits in range", "WalletLedger type FUNDING, direction CREDIT", "Funding by provider"],
    ["Revenue recognised (period)", "sum of PURCHASE + RENEWAL + VOUCHER_SALE debits in range minus REFUND/REVERSAL credits", "WalletLedger.type, direction, amount", "Revenue recognition table"],
    ["Wallet liabilities", "sum of all wallet balances, current snapshot (equals ledger replay)", "Wallet.balance", "Liability movement table"],
    ["Payment success rate", "SUCCESSFUL / all payments initiated in range, count and value", "Payment.status", "Payment funnel"],
    ["Provider settlement (period)", "successful payment value grouped by provider", "Payment.provider, confirmedAt", "Provider reconciliation"],
    ["Agent wholesale purchases", "value purchased by agents in range (platform inventory cash-out)", "VoucherTransaction PURCHASED_BY_AGENT, Voucher.wholesaleCost", "Agent channel recon"],
    ["Channel sales recorded", "agent voucher retail sales recorded in range (settled off-platform in v1)", "Voucher.retailPrice, soldAt", "Channel recon note"],
    ["Reconciliation exceptions", "count of open exceptions (table 8 classes)", "Recon job output", "Exception list"],
  ]
));
c.push(h2("6.3 Revenue Recognition and Funding"));
c.push(body("The revenue recognition table lists, per period, the ledger type breakdown of money the platform collected: PURCHASE debits (wallet-funded subscription purchases), RENEWAL debits, VOUCHER_SALE debits (wallet-linked voucher commerce once the Stage 3 rail activates), and the REFUND/REVERSAL credits that reduce them, yielding net recognised revenue per period. Funding is reported separately and prominently: FUNDING credits grouped by provider and month (the central endpoint's fundingByMonth aggregation over a trailing 180-day window is the seed of this table, extended to arbitrary ranges). The two figures are deliberately not additive and the report labels them so: funding is cash in held as a liability; revenue is the moment that liability converts to earned value. A movement table reconciles the two - opening liability plus funding minus recognised revenue plus adjustments equals closing liability - and any period where that identity fails is itself a reconciliation exception."));
c.push(h2("6.4 Payment Funnel and Provider Mix"));
c.push(body("The payment funnel table follows the FR-PAY-005 status lifecycle: INITIATED, PENDING, SUCCESSFUL, FAILED, EXPIRED, REVERSED, REFUNDED, with count and value per state for the range and a conversion view from initiated to successful. The provider mix table groups successful value by provider (Flutterwave, Paystack, bank transfer, wallet), which is the input to the daily provider-vs-ledger reconciliation the readiness plan schedules as item F2. The funnel surfaces idempotency health too: payments whose confirm path answered deduplicated (the FR-PAY-004 semantics proven by load scenario L3) are counted so finance can see duplicate-delivery pressure per provider rather than discovering it as a mismatch later."));
c.push(h2("6.5 Wallet Liabilities and the Zero-Drift Proof"));
c.push(body("Wallet liabilities are the platform's customer float: the sum of every wallet balance. The report shows the current figure, its month-over-month movement, and its composition by account category. Because balances equal ledger sums by construction (FR-WAL-003/007, the invariant every verification run asserts as zero wallet drift), the liability figure is self-auditing: the report includes a standing integrity check that recomputes each wallet balance from its ledger rows and reports any divergence as an exception. This turns the zero-drift property from a test-suite claim into a production control the finance manager can observe daily."));
c.push(h2("6.6 Agent Wholesale Reconciliation"));
c.push(body("The agent wholesale view reconciles three quantities that must agree per period: the wholesale value of inventory transferred to agents (VoucherTransaction PURCHASED_BY_AGENT summed over Voucher.wholesaleCost), the agents' recorded spend (Agent.monthlySpendKobo, the FR-AGT-007 limit accumulator), and the platform's cash expectation for that spend (per the Stage 3 funding decision, today recorded as an accrual pending the agent-balance rail). It also reports inventory disposition: of everything agents purchased, how much is sold, redeemed, unsold-and-valid, expired or returned - the channel-level counterpart of the agent report's stock section, and the figure that tells finance what value sits outside the platform's own till. The channel sales recorded KPI closes the loop: retail value recorded at sale, settlement of which stays with the agent in v1 exactly as section 2.2 states."));
c.push(h2("6.7 Refunds, Reversals and Reconciliation Exceptions"));
c.push(body("Refund and reversal activity is reported from the ledger types REFUND and REVERSAL plus the payment states REFUNDED and REVERSED (FR-PAY-008 approval rules govern which rows may exist). Reconciliation exceptions are classified, counted and listed - the table below is the exception taxonomy the daily provider reconciliation job raises, and every class links to the records that prove it. Exports here are the accounting hand-off: a CSV of the period's ledger rows (reference, wallet, direction, type, amount, timestamp) and a CSV of the payment register, both audit-annotated (BR-039/040) so an external auditor can replay the period without platform access."));
c.push(caption(8, "Reconciliation exception classes"));
c.push(makeTable(
  ["Class", "Meaning", "Primary evidence", "First action"],
  [20, 34, 24, 22],
  [
    ["PROVIDER_MISMATCH", "Provider settlement for a period differs from successful Payment records", "Payment.providerRef vs settlement file", "Pull provider statement; match by reference"],
    ["DUPLICATE_CREDIT", "More than one FUNDING credit for one provider transaction reference", "WalletLedger unique-reference guard output", "Reverse the extra credit via ADJUSTMENT (append-only)"],
    ["LEDGER_DRIFT", "A wallet balance diverges from its ledger replay", "Integrity check of section 6.5", "Freeze writes for the wallet; replay and adjust"],
    ["ORPHAN_CONFIRM", "A confirm/webhook arrived for an unknown or expired reference", "Webhook log, Payment reference index", "Investigate provider retry; respond idempotent no-op"],
    ["STUCK_PENDING", "Payment PENDING beyond the expiry window", "Payment.status, initiatedAt", "Query provider status; close as FAILED/EXPIRED"],
    ["AGENT_SPEND_DRIFT", "Agent.monthlySpendKobo disagrees with the transaction sum", "Agent vs VoucherTransaction", "Recompute accumulator; audit BR-012 purchases"],
  ]
));
c.push(h2("6.8 API Contract"));
c.push(body("GET /api/reports/finance?from&to&provider, authorised by finance.read plus reports.view; the fund/confirm actions remain separate transactional endpoints, not report features. Response sections: { kpis, revenueRecognition[], funding[], paymentFunnel[], providerMix[], liabilities, agentWholesale[], exceptions[], integrity }. The integrity block carries the zero-drift recomputation result and the liability identity check of section 6.3. CSV exports are per section with the audit annotation of section 2.4; the ledger export additionally filters to COMMITTED rows and includes the REVERSED flag so reversals never double-appear."));

// ------------------------------------------------ 7. Cross-cutting
c.push(h1("7. Cross-Cutting Design"));
c.push(h2("7.1 Permission and Scope Matrix"));
c.push(body("One matrix governs all four reports; it is the enforceable contract behind every endpoint, checked server-side with the existing RBAC helpers (hasPermission plus assertPermission, FR-IAM-007). Scope here means the row filter applied before aggregation - the platform never aggregates first and trims later, because partial aggregates leak."));
c.push(caption(9, "Permission and scope matrix for the sales report family"));
c.push(makeTable(
  ["Report object", "Agent", "Agent Manager", "Marketing Manager", "Finance Manager"],
  [28, 18, 18, 18, 18],
  [
    ["Own voucher purchases / sales / stock", "Own rows", "Own-scope agents", "Aggregate only", "Aggregate + value"],
    ["Agent league table", "-", "Own-scope agents", "Aggregate channel mix", "Aggregate + value"],
    ["Commission accrual", "-", "Own-scope agents (accrual)", "-", "Aggregate (accrual)"],
    ["Revenue by product / channel / area", "-", "-", "Full aggregate", "Full aggregate"],
    ["Promotion performance", "-", "-", "Full (promotions.read)", "Aggregate value side"],
    ["Ledger rows / payment register", "-", "-", "-", "Full (finance.read)"],
    ["Wallet liabilities / integrity", "-", "-", "Aggregate count only", "Full"],
    ["Reconciliation exceptions", "-", "-", "-", "Full"],
    ["CSV / PDF export", "Own data", "Own-scope data", "Aggregates (no PII)", "Full, audit-annotated"],
  ]
));
c.push(h2("7.2 Drill-Down and Export Patterns"));
c.push(body("Drill-down follows one pattern everywhere: KPI card to pre-filtered section, section row to the underlying record, record to its audit trail. The UI-UX mandate that dashboard cards link to the relevant filtered detail page is implemented literally - a marketing revenue card opens the revenue-by-product table already bounded to the card's period; a finance exception row opens the exact Payment or Ledger records that raised it. Exports inherit the caller's exact row scope (the same SQL result, serialised), which makes an export a faithful snapshot rather than a re-query; each export writes an audit entry naming actor, section, range and row count (BR-040). CSV is the default for tabular sections, PDF for the KPI snapshot page, and both render naira with the platform formatter."));
c.push(h2("7.3 Performance and Materialisation"));
c.push(body("Interactive queries rely on the schema's existing indexes (ownerAgentId, status, batchId on Voucher; type on WalletLedger; status on Payment) and the groupBy aggregation style the central endpoint already uses; the load plan's 200 ms working target bounds every KPI card. Three materialisations are specified rather than improvised: nightly period snapshots for the agent league table (so 90-day trend windows do not replay raw vouchers on every open), a promotion roll-up refreshed on entitlement grant and redemption (cheap writes, accurate reads), and the finance integrity check running off-peak with its result cached until the next ledger write for the affected wallet. On the production PostgreSQL target (readiness item D1) the same queries gain parallel aggregates; nothing in this specification depends on SQLite limitations."));
c.push(h2("7.4 Audit, Privacy and Formatting"));
c.push(body("Three hygiene rules close the design. Privacy: the agent role sees masked voucher codes and account numbers only (BR-041 data minimisation); the marketing role sees aggregates and cohort IDs, never customer rows; finance sees full rows because reconciliation requires them, under audit. Audit: report access itself is not audited per read (it would flood the trail), but every export and every exception-acknowledgement action is. Formatting: all money renders in naira from kobo integers with the shared formatter; percentages carry one decimal; timestamps render in Africa/Lagos with the UTC instant available on hover or export, matching the period rules of section 2.3."));
c.push(h2("7.5 Verification Hooks"));
c.push(body("The report family inherits the platform's verification discipline. The implemented-rules suite gains checks for: exact per-unit margin arithmetic against seeded batches, sell-through and redemption-rate formulas, the channel-mix attribution matching Subscription.source, and the agent-manager scope isolation (a manager of region A receives no region-B rows - the same negative-path style as the cross-tenant guards already verified). Finance report checks reuse the zero-drift invariant and assert the liability identity of section 6.3 on a seeded period. Load coverage follows the L3/L4 precedent: a 50-way concurrent sale burst against the agent sell path must leave league-table totals equal to single-threaded replay. These hooks make the reports themselves part of the regression gate instead of untested presentation."));

// ------------------------------------------------ 8. Roadmap
c.push(h1("8. Implementation Status and Delivery Roadmap"));
c.push(h2("8.1 Current State"));
c.push(body("The platform already ships the substrate this specification builds on: the central reports endpoint aggregates usage, funding, margins, subscription mix and payment status; the agent portal renders stock-in-hand, units-sold and stock-at-cost cards; the agents view lists per-agent inventory with cost; the finance console works the wallet, payment and provider flows; RBAC scopes every module server-side. What the four chapters add is role-shaped depth: exact margin arithmetic, league and exception views, promotion performance, recognition and reconciliation tables, exports and drill-down. The table below states the gap per capability so the roadmap is auditable."));
c.push(caption(10, "Capability status against this specification"));
c.push(makeTable(
  ["Capability", "Status today", "Gap to this specification"],
  [30, 34, 36],
  [
    ["Sales data capture (streams of table 2)", "Complete and verified (FR-VCH-008/009 snapshots, ledger idempotency, 25/25 suite)", "None - reports read committed records only"],
    ["Central sales aggregations", "GET /api/reports: usage, funding 180d, agent margins (average-cost), subs mix, payment status", "Exact per-unit margins; period selector; role-scoped endpoints"],
    ["Agent report (chapter 3)", "Portal KPI cards + buy/sell dialogs", "Seven UI-UX 5.7 sections, ageing buckets, exports, masked codes"],
    ["Agent manager report (chapter 4)", "Agents view: per-agent inventory list", "League table, exception lists, commission accrual, region scope"],
    ["Marketing report (chapter 5)", "Central aggregates visible in reports view", "Channel attribution, promotion performance, funnel, retention"],
    ["Finance report (chapter 6)", "Finance console + payment status aggregates", "Recognition table, liability movement, exception taxonomy, integrity block"],
    ["Exports and drill-down", "Not implemented", "CSV/PDF per section with audit annotation (UI-UX 4.15)"],
    ["Nightly materialisations", "Not implemented", "League snapshots, promotion roll-up, integrity check (7.3)"],
  ]
));
c.push(h2("8.2 Delivery Phases"));
c.push(body("Phase 1 (reporting core, no gate dependency): role-scoped endpoints /api/reports/agent, /agents, /marketing, /finance; exact per-unit margin arithmetic replacing the average-cost approximation; KPI headers; the league table; the recognition and funding tables; the integrity block. Phase 2 (depth): the seven agent sections with ageing buckets, the exception lists, promotion performance, funnel and retention, drill-down navigation and CSV exports with audit annotation. Phase 3 (management layer): targets and commission accrual views, nightly materialisations, PDF snapshots. Each phase lands with its verification hooks (7.5) green; the phases are ordered so that every earlier phase is useful standalone and nothing in phases 1-2 waits on any open business decision."));
c.push(h2("8.3 Dependencies on Standing Gates"));
c.push(body("Exactly three columns in this specification wait on the Stage 3 agent-commerce gate (BRD decisions 1-3), and each degrades gracefully today. The agent purchase funding rail: the review recommends an agent prepaid balance on the same append-only ledger pattern; when approved, VOUCHER_SALE and agent-funding ledger rows join the recognition table automatically because the ledger already has the types reserved. Retail price bounds: per-product minimum and maximum bounds change no report column - they tighten the retailPrice snapshot distribution the margin reports consume. Unsold-stock returns: with the recommended no-returns start, the RETURNED transaction type stays empty and sell-through denominators need no adjustment; if returns are approved later, FR-VCH-014 makes the rule configurable and section 3.4 already defines the reporting treatment. The commission basis (rate x margin versus rate x retail) is flagged in chapter 4 as an accrual-only view precisely so payout engineering never precedes the decision."));

// ------------------------------------------------ 9. Mapping
c.push(h1("9. Requirement Mapping and Assumptions"));
c.push(body("The table below closes traceability: every requirement this specification relies on, mapped to the chapter that realises it. It reads against the BRD v2.3 business rules and acceptance criteria, the SRS v1.0 functional requirements, and the UI-UX specification's reporting clauses, so a reviewer can verify the design without opening the source documents."));
c.push(caption(11, "Requirement-to-chapter mapping"));
c.push(makeTable(
  ["Requirement", "Text (abridged)", "Realised in"],
  [22, 48, 30],
  [
    ["BRD 18 / AC-036", "Management reports cover customers, revenue, agents, vouchers, payments, wallets, promotions, reconciliation", "Chapters 3-6 (one role view each), chapter 7 cross-cutting"],
    ["AC-035 / FR-PAY-007", "Finance can reconcile; internal vs provider reconciliation", "Sections 6.4, 6.7, exception taxonomy table 8"],
    ["FR-VCH-013", "Agent stock and margin reports", "Chapter 3 (agent) and 4.2 (league), exact-margin rule 3.4"],
    ["FR-VCH-005..009, 012", "Agent purchase, ownership transfer, cost snapshot, sale/redemption separation, lifecycle events", "Sale streams table 2; sections 3.3, 3.4"],
    ["FR-AGT-003..008", "Agent states, wholesale pricing, permitted inventory/scope, limits, auditability", "Sections 3.1, 3.2 (limit card), 4.1, 4.3, transaction history"],
    ["BR-012/013/014/015/016", "Buy-before-resale; ownership traceable; sale vs redemption distinct; no double redemption; agent access restricted", "Sections 3.1, 3.3, 3.4; scope matrix table 9"],
    ["FR-USG-008", "Administrators access authorised usage reports", "Shared infrastructure 2.4 (authorised = RBAC-scoped per table 9)"],
    ["FR-PRO-001, BR-017/018/019", "Marketing configures promotions; benefits separate, non-duplicable, non-cashable", "Sections 5.2 (promo KPIs), 5.4 (zero-revenue principle)"],
    ["FR-FUP-015", "Per-policy promo-FUP counting knob", "Section 5.4 (FUP treatment flag on promotion rows)"],
    ["FR-WAL-003/005/006/007/009, FR-PAY-004", "Ledger completeness, unique references, duplicate-credit guard, atomic debit, no partial renewal", "Sections 2.2, 6.3, 6.5; verified by 25/25 suite and load L3"],
    ["FR-SUB-004/005/008, FR-SUB-016, FR-PRD-008", "Scheduled activation, renewal, purchase vs activation time, commercial snapshot", "Sale streams table 2; sections 5.3 (booked volume), 6.3"],
    ["FR-PAY-005/008, F-13", "Payment status lifecycle; refunds under approval rules", "Sections 6.4 (funnel), 6.7 (refunds); refund rails decision flagged"],
    ["UI-UX 4.15 / 4.9 / 5.3 / 5.7", "Filters, ranges, export permissions, drill-down; agent list columns; agent dashboard cards; agent report list", "Sections 2.4, 3.2-3.3, 4.2, 7.2"],
    ["FR-IAM-002/003/007, BR-039/040/041", "Role permissions server-side; auditable transactions and privileged actions; customer data access control", "Sections 2.4, 7.1, 7.4 (scope, audit, privacy)"],
  ]
));
c.push(body("Assumptions are stated so reviewers can challenge them cheaply. (1) Recognition timestamps follow table 2's commit-time convention; a different convention changes table 2 only, not any report structure. (2) Report days follow the Africa/Lagos calendar; the platform stores UTC instants, so period boundaries are a rendering-layer concern. (3) NGN-only pricing holds per the review's currency finding; a multi-currency future would add a currency dimension to every money table. (4) Commission accrues on margin per the review's theme-A recommendation, shown as accrual-only until the payout rail is decided. (5) Targets are a management-layer construct stored beside the agent, not a BRD requirement; the league table renders them as optional. (6) The exception taxonomy of table 8 is this specification's proposal for the F2 reconciliation job and may grow with production experience. With these assumptions recorded and the mapping above, the specification is complete and ready for phased delivery.", { after: 200 }));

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
    children: [new TextRun({ text: "Heedfx ISP - Sales Reporting Specification", size: 18, color: "808080", font: FONT })],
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
        title: "Sales Reporting Specification",
        subtitle: "Role views of sales for agents, agent managers, marketing managers and finance managers",
        englishLabel: "HEEDFX ISP",
        metaLines: [
          "Document: HFX-ISP-RPT-001 v1.0",
          "Basis: BRD v2.3 / SRS v1.0 / TAD v1.0 / UI-UX v1.0",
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
      ],
    },
    { // Section 3: body — Arabic from 1
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } },
      },
      headers: { default: docHeader },
      footers: { default: pageFooter() },
      children: c,
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync("/home/z/my-project/download/Heedfx_ISP_Sales_Reporting_Specification.docx", buf);
  console.log("saved docx:", buf.length, "bytes");
});
