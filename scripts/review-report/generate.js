// generate.js — assembles the Heedfx requirements review report (.docx)
const {
  Document, Packer, Paragraph, TextRun, Header, Footer, PageNumber,
  AlignmentType, SectionType, NumberFormat, LevelFormat, TableOfContents,
} = require("docx");
const fs = require("fs");
const path = require("path");

const H = require("./helpers");
const front = require("./content-front");
const mid = require("./content-mid");
const risk = require("./content-risk");
const readiness = require("./content-readiness");
const appendix = require("./content-appendix");

const OUT = "/home/z/my-project/download/Heedfx_ISP_Requirements_Review_Report.docx";

// ── page geometry ──
const pgSize = { width: 11906, height: 16838 };
const pgMargin = { top: 1440, bottom: 1440, left: 1701, right: 1417 };

// ── header / footer builders ──
function reportHeader() {
  return new Header({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 60 },
      children: [new TextRun({
        text: "Heedfx ISP Platform \u2014 Requirements Review and Analysis",
        size: 18, color: "808080", font: H.FONT_BODY,
      })],
    })],
  });
}
function pageNumFooter() {
  return new Footer({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "808080", font: H.FONT_BODY })],
    })],
  });
}

// ── cover config ──
const coverConfig = {
  title: "Requirements Review and Analysis Report",
  subtitle: "Heedfx ISP Subscriber Management Platform (WISP)",
  englishLabel: "REQUIREMENTS REVIEW",
  metaLines: [
    "Reviewed: HFX-ISP-BRD-001 v2.3  \u00b7  HFX-ISP-SRS-001 v1.0",
    "Reviewed: HFX-ISP-TAD-001 v1.0  \u00b7  HFX-ISP-UX-001 v1.0",
    "Prepared for: Heedfx Limited \u2014 Project Owner",
    "Date: 17 November 2026  \u00b7  Classification: Internal",
  ],
  footerLeft: "Heedfx Limited",
  footerRight: "Deep-Dive Review \u00b7 Conditional-Go Assessment",
  palette: { bg: H.P.bg, accent: H.P.accent, cover: H.P.cover },
};

// ── front matter (TOC) ──
const frontMatterChildren = [
  new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 480, after: 360 },
    children: [new TextRun({
      text: "Table of Contents",
      bold: true, size: 32, color: H.P.primaryHeading, font: H.FONT_HEAD,
    })],
  }),
  new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-3" }),
  new Paragraph({
    spacing: { before: 200 },
    children: [new TextRun({
      text: "Note: This Table of Contents is generated via field codes. To ensure page number accuracy after editing, please right-click the TOC and select \u201cUpdate Field.\u201d",
      italics: true, size: 18, color: "888888", font: H.FONT_BODY,
    })],
  }),
];

// ── body ──
const bodyChildren = [
  ...front.build(),
  ...mid.build(),
  ...risk.build(),
  ...readiness.build(),
  ...appendix.build(),
];

const numberingLevel = {
  level: 0,
  format: LevelFormat.DECIMAL,
  text: "%1.",
  alignment: AlignmentType.LEFT,
  style: { paragraph: { indent: { left: 720, hanging: 360 } } },
};

const doc = new Document({
  creator: "Heedfx Requirements Review",
  title: "Heedfx ISP Subscriber Management Platform \u2014 Requirements Review and Analysis Report",
  styles: {
    default: {
      document: {
        run: { font: H.FONT_BODY, size: 24, color: H.P.body },
        paragraph: { spacing: { line: 312 } },
      },
      heading1: {
        run: { font: H.FONT_HEAD, size: 32, bold: true, color: H.P.primaryHeading },
        paragraph: { spacing: { before: 400, after: 180, line: 312 }, outlineLevel: 0 },
      },
      heading2: {
        run: { font: H.FONT_HEAD, size: 28, bold: true, color: H.P.primaryHeading },
        paragraph: { spacing: { before: 280, after: 140, line: 312 }, outlineLevel: 1 },
      },
      heading3: {
        run: { font: H.FONT_HEAD, size: 24, bold: true, color: H.P.primaryHeading },
        paragraph: { spacing: { before: 220, after: 110, line: 312 }, outlineLevel: 2 },
      },
    },
  },
  numbering: {
    config: [
      { reference: "start-now", levels: [numberingLevel] },
      { reference: "actions", levels: [numberingLevel] },
    ],
  },
  sections: [
    {
      // Section 1: Cover — margin 0, no header/footer, no page numbers
      properties: {
        page: { size: pgSize, margin: { top: 0, bottom: 0, left: 0, right: 0 } },
      },
      children: H.buildCoverR1(coverConfig),
    },
    {
      // Section 2: Front matter (TOC) — Roman numerals
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN } },
      },
      headers: { default: reportHeader() },
      footers: { default: pageNumFooter() },
      children: frontMatterChildren,
    },
    {
      // Section 3: Body — Arabic numerals restarting at 1
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } },
      },
      headers: { default: reportHeader() },
      footers: { default: pageNumFooter() },
      children: bodyChildren,
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync(OUT, buf);
  console.log("written:", OUT, buf.length, "bytes");
});
