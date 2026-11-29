// Ad-hoc: emit the exact buyer-facing receipt (text + printed HTML) to verify
// the de-cluttered content — no Sold-by/Buyer lines, no internal rule IDs.
import { buildReceiptText, buildReceiptHtml } from "@/components/isp/voucher-receipt";
import { writeFileSync } from "node:fs";
const r = { items: [{ code: "HFXV-BF7D-7BA3-FF2D", product: "Day Pass 24h", retailNaira: 500 }], totalNaira: 500 };
const when = new Date("2026-11-19T10:00:00");
console.log("--- text (copy/email/WhatsApp body) ---");
console.log(buildReceiptText(r, when));
writeFileSync("/tmp/render/receipt-print.html", buildReceiptHtml(r, when));
console.log("--- HTML written to /tmp/render/receipt-print.html ---");
