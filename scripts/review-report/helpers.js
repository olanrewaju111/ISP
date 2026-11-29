// helpers.js — shared builders for the Heedfx requirements review report (English, Profile A formal)
const {
  Paragraph, TextRun, Table, TableRow, TableCell, ImageRun, PageBreak,
  AlignmentType, HeadingLevel, WidthType, BorderStyle, ShadingType,
  TableLayoutType, VerticalAlign,
} = require("docx");
const fs = require("fs");
const path = require("path");

// ── Palette: DS-1 Deep Sea (report default, general business) ──
const P = {
  bg: "0B1C2C",
  accent: "529286",
  primaryHeading: "0B1C2C",   // body headings: deep sea navy
  body: "000000",             // Profile A: pure black body text
  secondary: "505A64",
  cover: { titleColor: "FFFFFF", subtitleColor: "B0B8C0", metaColor: "90989F", footerColor: "687078" },
  table: { headerBg: "529286", headerText: "FFFFFF", accentLine: "529286", innerLine: "BECFCC", surface: "E8ECEB" },
};

const FONT_BODY = { ascii: "Times New Roman", eastAsia: "SimSun" };
const FONT_HEAD = { ascii: "Times New Roman", eastAsia: "SimHei" };
const FONT_SANS = { ascii: "Arial", eastAsia: "SimHei" };

// ── Border constants ──
const NB = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const noBorders = { top: NB, bottom: NB, left: NB, right: NB };
const allNoBorders = { top: NB, bottom: NB, left: NB, right: NB, insideHorizontal: NB, insideVertical: NB };

// ── Rich text: parse **bold** segments ──
function richRuns(text, opts = {}) {
  const size = opts.size || 24;
  const color = opts.color || P.body;
  const font = opts.font || FONT_BODY;
  const italics = !!opts.italics;
  const runs = [];
  const parts = String(text).split(/\*\*/);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === "") continue;
    runs.push(new TextRun({ text: parts[i], size, color, font, italics, bold: i % 2 === 1 }));
  }
  if (runs.length === 0) runs.push(new TextRun({ text: "", size, color, font, italics }));
  return runs;
}

// ── Headings (manual numbers included in text) ──
function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 400, after: 180, line: 312 },
    keepNext: true,
    children: [new TextRun({ text, bold: true, size: 32, color: P.primaryHeading, font: FONT_HEAD })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 280, after: 140, line: 312 },
    keepNext: true,
    children: [new TextRun({ text, bold: true, size: 28, color: P.primaryHeading, font: FONT_HEAD })],
  });
}
function h3(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_3,
    spacing: { before: 220, after: 110, line: 312 },
    keepNext: true,
    children: [new TextRun({ text, bold: true, size: 24, color: P.primaryHeading, font: FONT_HEAD })],
  });
}

// ── Body paragraph (English: justified, no first-line indent) ──
function p(text, opts = {}) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after: opts.after !== undefined ? opts.after : 120, line: 312 },
    keepNext: !!opts.keepNext,
    children: richRuns(text, opts),
  });
}

// ── Bullet item ──
function bullet(text, opts = {}) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    bullet: { level: 0 },
    spacing: { after: 60, line: 312 },
    children: richRuns(text, opts),
  });
}

// ── Numbered list item (requires numbering config reference) ──
function numItem(reference, text, opts = {}) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    numbering: { reference, level: 0 },
    spacing: { after: 60, line: 312 },
    children: richRuns(text, opts),
  });
}

// ── Table caption ("Table N: ...") ──
let tableCounter = 0;
function tableCaption(text) {
  tableCounter += 1;
  return new Paragraph({
    keepNext: true,
    spacing: { before: 160, after: 80, line: 312 },
    children: [
      new TextRun({ text: "Table " + tableCounter + ": ", bold: true, size: 21, color: P.primaryHeading, font: FONT_BODY }),
      new TextRun({ text, size: 21, color: P.secondary, font: FONT_BODY }),
    ],
  });
}

// ── Business table: Horizontal-Only style with DS-1 tokens ──
// headers: array of strings; rows: array of arrays (strings, may contain **bold**)
function dataTable(headers, rows, widths, opts = {}) {
  const fontSize = opts.fontSize || 20;
  const headerFontSize = opts.headerFontSize || fontSize;
  const cellMargins = { top: 60, bottom: 60, left: 100, right: 100 };

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: headers.map((text, i) => new TableCell({
      width: { size: widths[i], type: WidthType.PERCENTAGE },
      shading: { type: ShadingType.CLEAR, fill: P.table.headerBg },
      margins: cellMargins,
      verticalAlign: VerticalAlign.CENTER,
      children: [new Paragraph({
        spacing: { line: 276 },
        children: [new TextRun({ text, bold: true, size: headerFontSize, color: P.table.headerText, font: FONT_SANS })],
      })],
    })),
  });

  const dataRows = rows.map((cells, rIdx) => new TableRow({
    cantSplit: true,
    children: cells.map((cellText, i) => new TableCell({
      width: { size: widths[i], type: WidthType.PERCENTAGE },
      shading: (opts.zebra && rIdx % 2 === 1)
        ? { type: ShadingType.CLEAR, fill: P.table.surface }
        : { type: ShadingType.CLEAR, fill: "FFFFFF" },
      margins: cellMargins,
      children: [new Paragraph({
        alignment: opts.centerCols && opts.centerCols.includes(i) ? AlignmentType.CENTER : AlignmentType.LEFT,
        spacing: { line: 276 },
        children: richRuns(cellText, { size: fontSize }),
      })],
    })),
  }));

  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: P.table.accentLine },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: P.table.accentLine },
      left: NB, right: NB,
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: P.table.innerLine },
      insideVertical: NB,
    },
    rows: [headerRow, ...dataRows],
  });
}

// ── Callout box (verdict / key takeaway): single-cell table, surface fill, accent left bar ──
function callout(title, text) {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: {
      top: NB, bottom: NB, right: NB,
      left: { style: BorderStyle.SINGLE, size: 24, color: P.accent },
      insideHorizontal: NB, insideVertical: NB,
    },
    rows: [new TableRow({
      cantSplit: true,
      children: [new TableCell({
        width: { size: 100, type: WidthType.PERCENTAGE },
        shading: { type: ShadingType.CLEAR, fill: P.table.surface },
        margins: { top: 120, bottom: 120, left: 200, right: 200 },
        children: [
          new Paragraph({
            spacing: { after: 60, line: 300 },
            children: [new TextRun({ text: title, bold: true, size: 22, color: P.primaryHeading, font: FONT_SANS })],
          }),
          new Paragraph({
            alignment: AlignmentType.JUSTIFIED,
            spacing: { line: 300 },
            children: richRuns(text, { size: 21 }),
          }),
        ],
      })],
    })],
  });
}

// ── Figure embed with aspect-ratio preservation ──
function figure(imgPath, captionText, displayWidthPx = 560) {
  const buf = fs.readFileSync(imgPath);
  // PNG header: width at bytes 16-19, height at 20-23 (big-endian)
  const origW = buf.readUInt32BE(16);
  const origH = buf.readUInt32BE(20);
  const h = Math.round(displayWidthPx * origH / origW);
  const paragraph = new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 120, after: 60 },
    keepNext: true,
    children: [new ImageRun({ data: buf, transformation: { width: displayWidthPx, height: h }, type: "png" })],
  });
  const caption = new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { after: 160, line: 276 },
    children: [
      new TextRun({ text: "Figure " + figure.figN + ": ", bold: true, size: 20, color: P.primaryHeading, font: FONT_BODY }),
      new TextRun({ text: captionText, size: 20, color: P.secondary, font: FONT_BODY }),
    ],
  });
  figure.figN += 1;
  return [paragraph, caption];
}
figure.figN = 1;

// ── Page break paragraph ──
function pageBreak() {
  return new Paragraph({ children: [new PageBreak()] });
}

// ── Cover title layout (English-aware width estimation) ──
function estimateTextWidth(text, pt) {
  let w = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f]/.test(ch)) w += pt * 20;
    else w += pt * 11; // average Latin glyph incl. bold
  }
  return w;
}

function splitTitleLines(title, maxWidthTwips, pt) {
  const words = title.split(" ");
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? current + " " + word : word;
    if (estimateTextWidth(candidate, pt) <= maxWidthTwips || current === "") {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  // orphan prevention: merge a very short last line
  if (lines.length > 1 && lines[lines.length - 1].length <= 4) {
    const last = lines.pop();
    lines[lines.length - 1] += " " + last;
  }
  return lines;
}

function calcTitleLayout(title, maxWidthTwips, preferredPt = 34, minPt = 24) {
  let titlePt = preferredPt;
  let lines;
  while (titlePt >= minPt) {
    lines = splitTitleLines(title, maxWidthTwips, titlePt);
    const fits = lines.every(l => estimateTextWidth(l, titlePt) <= maxWidthTwips);
    if (lines.length <= 3 && fits) break;
    titlePt -= 2;
  }
  if (!lines || lines.length > 3) {
    titlePt = minPt;
    lines = splitTitleLines(title, maxWidthTwips, minPt);
  }
  return { titlePt, titleLines: lines };
}

function calcCoverSpacing(params) {
  const {
    titleLineCount = 1, titlePt = 36, hasSubtitle = false,
    hasEnglishLabel = false, metaLineCount = 0,
    fixedHeight = 800, pageHeight = 16838,
    marginTop = 0, marginBottom = 0,
  } = params;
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

// ── Recipe R1: Pure Paragraph Cover (left-aligned, dark bg, zero nested tables) ──
function buildCoverR1(config) {
  const C = config.palette;
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 34, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length,
    fixedHeight: 400,
  });
  const accentLeft = { style: BorderStyle.SINGLE, size: 8, color: C.accent, space: 12 };
  const children = [];

  // 1. top whitespace
  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));

  // 2. english label with accent bottom border
  if (config.englishLabel) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: C.accent, space: 8 } },
      children: [new TextRun({
        text: config.englishLabel.split("").join("  "),
        size: 18, color: C.accent, font: FONT_SANS, characterSpacing: 40,
      })],
    }));
  }

  // 3. main title
  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], size: titleSize, bold: true, color: C.cover.titleColor, font: FONT_SANS })],
    }));
  }

  // 4. subtitle
  if (config.subtitle) {
    children.push(new Paragraph({
      indent: { left: padL }, spacing: { after: 800, line: 340, lineRule: "atLeast" },
      children: [new TextRun({ text: config.subtitle, size: 24, color: C.cover.subtitleColor, font: FONT_SANS })],
    }));
  }

  // 5. meta lines with left accent border
  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      indent: { left: padL + 200 }, spacing: { after: 80 },
      border: { left: accentLeft },
      children: [new TextRun({ text: line, size: 22, color: C.cover.metaColor, font: FONT_SANS })],
    }));
  }

  // 6. bottom whitespace
  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));

  // 7. footer with top accent separator
  children.push(new Paragraph({
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: C.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerLeft || "", size: 16, color: C.cover.footerColor, font: FONT_SANS }),
      new TextRun({ text: "                                        " }),
      new TextRun({ text: config.footerRight || "", size: 16, color: C.cover.footerColor, font: FONT_SANS }),
    ],
  }));

  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill: C.bg },
        borders: noBorders,
        verticalAlign: VerticalAlign.TOP,
        children,
      })],
    })],
  })];
}

module.exports = {
  P, FONT_BODY, FONT_HEAD, FONT_SANS, NB, noBorders, allNoBorders,
  richRuns, h1, h2, h3, p, bullet, numItem, tableCaption, dataTable,
  callout, figure, pageBreak, buildCoverR1,
};
