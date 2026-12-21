"use client";

// SaleSuccessPanel — the single full-code reveal surface in the whole system
// (FR-VCH-009). Everywhere else voucher codes are masked (last 6 digits hidden,
// see maskVoucherCode) for protection against shoulder-surfing and code
// skimming; immediately after a sale is recorded, the complete codes are shown
// here so the agent can deliver them to the buyer by printing, writing them
// down, emailing or sharing on WhatsApp. Closing the dialog hides them again.
//
// Receipt content is deliberately minimal (UI/UX spec §5.6 — "Receipt or
// transaction reference"): date, the codes with product and price paid, the
// total and the redemption-safety note. Internal attributions (sold-by agent,
// buyer identity — those live on the sale record and audit log) and internal
// rule IDs (FR-VCH-*/BR-*) never appear on the buyer-facing document.

import { Button } from "@/components/ui/button";
import { CheckCircle2, Copy, Printer, Mail, MessageCircle, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { naira } from "@/lib/format";

export type SoldItem = { code: string; product: string; retailNaira: number };

export type SaleReceipt = {
  items: SoldItem[];
  totalNaira: number;
};

function fmtWhen(d: Date): string {
  return d.toLocaleString("en-NG", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function buildReceiptText(r: SaleReceipt, soldAt: Date = new Date()): string {
  const lines = [
    "MYWORLDCONNECT — VOUCHER RECEIPT",
    `Date: ${fmtWhen(soldAt)}`,
    "",
    ...r.items.flatMap((i) => [i.code, `  ${i.product} — ${naira(i.retailNaira, false)}`]),
    "",
    `Total: ${naira(r.totalNaira, false)}`,
    "",
    "Keep these codes safe — each code activates one subscription and can be redeemed only once.",
  ];
  return lines.join("\n");
}

export function buildReceiptHtml(r: SaleReceipt, soldAt: Date = new Date()): string {
  const rows = r.items
    .map(
      (i) => `<tr>
        <td class="code">${i.code}</td>
        <td class="muted">${i.product}</td>
        <td class="num">${naira(i.retailNaira, false)}</td>
      </tr>`,
    )
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>MyWorldConnect voucher receipt</title>
<style>
  body { font-family: ui-monospace, "Courier New", monospace; color: #0f172a; margin: 24px; }
  h1 { font-size: 15px; letter-spacing: 1px; margin: 0 0 2px; }
  .sub { font-size: 11px; color: #475569; margin: 0 0 16px; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  td, th { padding: 7px 6px; border-bottom: 1px solid #e2e8f0; font-size: 12px; text-align: left; }
  th { font-size: 10px; text-transform: uppercase; letter-spacing: 1px; color: #64748b; }
  .code { font-weight: 700; font-size: 13px; }
  .num { text-align: right; }
  .muted { color: #475569; }
  .total td { border-top: 2px solid #0f172a; border-bottom: none; font-weight: 700; font-size: 13px; }
  .note { font-size: 10px; color: #64748b; margin-top: 14px; border-top: 1px dashed #cbd5e1; padding-top: 8px; }
  @media print { body { margin: 12mm; } }
</style></head><body>
<h1>MYWORLDCONNECT — VOUCHER RECEIPT</h1>
<p class="sub">${fmtWhen(soldAt)}</p>
<table>
  <thead><tr><th>Code</th><th>Product</th><th class="num">Price</th></tr></thead>
  <tbody>${rows}<tr class="total"><td colspan="2">Total</td><td class="num">${naira(r.totalNaira, false)}</td></tr></tbody>
</table>
<p class="note">Keep these codes safe — each code activates one subscription and can be redeemed only once.</p>
</body></html>`;
}

function printReceipt(r: SaleReceipt) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.position = "fixed";
  frame.style.right = "0";
  frame.style.bottom = "0";
  frame.style.width = "0";
  frame.style.height = "0";
  frame.style.border = "0";
  document.body.appendChild(frame);
  const win = frame.contentWindow;
  const doc = win?.document;
  if (!win || !doc) return;
  doc.open();
  doc.write(buildReceiptHtml(r));
  doc.close();
  const fire = () => {
    try {
      win.focus();
      win.print();
    } finally {
      setTimeout(() => frame.remove(), 1500);
    }
  };
  // give the iframe document a tick to lay out before opening the print dialog
  setTimeout(fire, 120);
}

export function SaleSuccessPanel({ receipt, onDone }: { receipt: SaleReceipt; onDone: () => void }) {
  const text = () => buildReceiptText(receipt);

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(text());
      toast.success(`Copied ${receipt.items.length} full code(s) — ready to paste into email or WhatsApp`);
    } catch {
      toast.error("Copy failed — use Print or write the codes down");
    }
  };

  const copyOne = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      toast.success(`Copied ${code}`);
    } catch {
      toast.info(code);
    }
  };

  const shareEmail = () => {
    const subject = encodeURIComponent(`Your MyWorldConnect voucher code${receipt.items.length > 1 ? "s" : ""}`);
    window.location.href = `mailto:?subject=${subject}&body=${encodeURIComponent(text())}`;
  };

  const shareWhatsApp = () => {
    const url = `https://wa.me/?text=${encodeURIComponent(text())}`;
    window.open(url, "_blank", "noopener,noreferrer");
  };

  return (
    <div className="space-y-3" data-testid="sale-receipt">
      <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
        <div className="text-sm">
          <p className="font-medium text-emerald-800">
            Sale recorded — {receipt.items.length} code{receipt.items.length > 1 ? "s" : ""} · {naira(receipt.totalNaira, false)}
          </p>
          <p className="text-xs text-emerald-700">
            Deliver the full code{receipt.items.length > 1 ? "s" : ""} below to the customer now — once this dialog
            closes they cannot be viewed again.
          </p>
        </div>
      </div>

      <div className="max-h-48 overflow-y-auto rounded-lg border bg-slate-50 px-3 py-2">
        <ul className="space-y-2">
          {receipt.items.map((i) => (
            <li key={i.code} className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-mono text-sm font-bold tracking-wide text-slate-900">{i.code}</p>
                <p className="text-xs text-muted-foreground">{i.product} · {naira(i.retailNaira, false)}</p>
              </div>
              <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" title="Copy this code" onClick={() => copyOne(i.code)}>
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <Button variant="outline" onClick={() => printReceipt(receipt)}><Printer className="mr-1 h-4 w-4" /> Print</Button>
        <Button variant="outline" onClick={copyAll}><Copy className="mr-1 h-4 w-4" /> Copy all</Button>
        <Button variant="outline" onClick={shareEmail}><Mail className="mr-1 h-4 w-4" /> Email</Button>
        <Button variant="outline" className="text-emerald-700 border-emerald-200 hover:bg-emerald-50" onClick={shareWhatsApp}>
          <MessageCircle className="mr-1 h-4 w-4" /> WhatsApp
        </Button>
      </div>

      <p className="flex items-start gap-1.5 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] text-slate-500">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        Full codes are shown only on this receipt — every other screen masks the last 6 digits. Once this dialog is
        closed, the complete codes cannot be viewed again.
      </p>

      <Button className="w-full bg-emerald-600 hover:bg-emerald-700" onClick={onDone}>Done</Button>
    </div>
  );
}
