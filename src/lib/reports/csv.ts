// Shared report helpers — CSV export per section with audit annotation (HFX-ISP-RPT-001 §2.4/7.2)
import { NextResponse } from "next/server";

// Formula-injection neutralization (OWASP CSV injection): report cells are
// rendered by spreadsheets, so a cell whose value begins with =, +, @, TAB or
// CR executes as a formula when the export opens in Excel/WPS/LibreOffice.
// A customer, product or agent name typed as `=HYPERLINK("http://evil","x")`
// must never survive the export. A leading "-" is only neutralized when the
// rest of the cell is NOT a plain number, so real negatives (-123, -1,250.50)
// keep rendering as numbers.
const FORMULA_PREFIX = /^[=+@\t\r-]/;
const PLAIN_NUMBER = /^-[\d,.\s]+$/;

function neutralize(s: string): string {
  if (!FORMULA_PREFIX.test(s)) return s;
  if (s.startsWith("-") && PLAIN_NUMBER.test(s)) return s;
  return `'${s}`;
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  if (rows.length === 0) return "";
  const cols = columns ?? Object.keys(rows[0]);
  const esc = (v: unknown): string => {
    const s = neutralize(v === null || v === undefined ? "" : String(v));
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = cols.join(",");
  const body = rows.map((r) => cols.map((c) => esc(r[c])).join(",")).join("\n");
  return `${head}\n${body}\n`;
}

export function csvResponse(name: string, csv: string, note: string): NextResponse {
  const annotated = `# MyWorldConnect report export — ${name}\n# Generated: ${new Date().toISOString()} (audit-annotated, BR-040)\n# ${note}\n${csv}`;
  return new NextResponse(annotated, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}.csv"`,
    },
  });
}

export function ageingBucket(createdAt: Date): "0-30" | "31-60" | "61-90" | "90+" {
  const days = Math.floor((Date.now() - createdAt.getTime()) / 864e5);
  if (days <= 30) return "0-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  return "90+";
}
