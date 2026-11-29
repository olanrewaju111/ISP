// Client-safe formatting helpers
// ---------------------------------------------------------------------------
// Voucher code masking (security — BR-013/FR-VCH-009):
// voucher codes are bearer credentials that activate bandwidth, so every
// surface on the system shows them with the last 6 digits hidden. Codes can
// only be skimmed off a shared screen or a network capture up to the masked
// prefix; the single full-code reveal is the post-sale receipt in the
// Record Retail Sale flow (and staff "Record agent sale"), delivered to the
// buyer via print / copy / email / WhatsApp.
// ---------------------------------------------------------------------------
export function maskVoucherCode(code: string | null | undefined): string {
  if (!code) return "";
  const s = String(code);
  if (s.length <= 6) return "•".repeat(s.length);
  return `${s.slice(0, -6)}••••••`;
}

export function naira(koboOrNaira: number, fromKobo = true): string {
  const v = fromKobo ? koboOrNaira / 100 : koboOrNaira;
  return `₦${v.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

export function fmtDate(d: string | Date | null | undefined): string {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" });
}

export function fmtDateTime(d: string | Date | null | undefined): string {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleString("en-NG", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function timeAgo(d: string | Date | null | undefined): string {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  const diff = Date.now() - date.getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export function daysUntil(d: string | Date | null | undefined): number | null {
  if (!d) return null;
  const date = typeof d === "string" ? new Date(d) : d;
  return Math.ceil((date.getTime() - Date.now()) / 864e5);
}

export function gb(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function kbps(k: number | null | undefined): string {
  if (!k) return "—";
  return k >= 1000 ? `${(k / 1000).toFixed(k % 1000 === 0 ? 0 : 1)} Mbps` : `${k} kbps`;
}

// Status color system per UI/UX §3.3 design tokens
export const STATUS_STYLES: Record<string, string> = {
  // positive
  ACTIVE: "bg-emerald-50 text-emerald-700 border-emerald-200",
  SUCCESSFUL: "bg-emerald-50 text-emerald-700 border-emerald-200",
  COMMITTED: "bg-emerald-50 text-emerald-700 border-emerald-200",
  ONLINE: "bg-emerald-50 text-emerald-700 border-emerald-200",
  RESOLVED: "bg-emerald-50 text-emerald-700 border-emerald-200",
  LIVE: "bg-emerald-50 text-emerald-700 border-emerald-200",
  APPROVED: "bg-emerald-50 text-emerald-700 border-emerald-200",
  REDEEMED: "bg-emerald-50 text-emerald-700 border-emerald-200",
  SOLD: "bg-emerald-50 text-emerald-700 border-emerald-200",
  NORMAL: "bg-emerald-50 text-emerald-700 border-emerald-200",
  // informational / pending
  PENDING: "bg-amber-50 text-amber-700 border-amber-200",
  PENDING_PAYMENT: "bg-amber-50 text-amber-700 border-amber-200",
  SCHEDULED: "bg-amber-50 text-amber-700 border-amber-200",
  RESERVED: "bg-amber-50 text-amber-700 border-amber-200",
  IN_PROGRESS: "bg-amber-50 text-amber-700 border-amber-200",
  PENDING_INSTALL: "bg-amber-50 text-amber-700 border-amber-200",
  PENDING_APPROVAL: "bg-amber-50 text-amber-700 border-amber-200",
  APPROACHING: "bg-amber-50 text-amber-700 border-amber-200",
  ALLOCATED: "bg-amber-50 text-amber-700 border-amber-200",
  INITIATED: "bg-amber-50 text-amber-700 border-amber-200",
  MAINTENANCE: "bg-amber-50 text-amber-700 border-amber-200",
  // warning
  THRESHOLD_REACHED: "bg-orange-50 text-orange-700 border-orange-200",
  ENFORCEMENT_PENDING: "bg-orange-50 text-orange-700 border-orange-200",
  EXPIRED: "bg-orange-50 text-orange-700 border-orange-200",
  OPEN: "bg-amber-50 text-amber-700 border-amber-200",
  // critical
  FAILED: "bg-red-50 text-red-700 border-red-200",
  SUSPENDED: "bg-red-50 text-red-700 border-red-200",
  RESTRICTED: "bg-red-50 text-red-700 border-red-200",
  ESCALATED: "bg-red-50 text-red-700 border-red-200",
  URGENT: "bg-red-50 text-red-700 border-red-200",
  HIGH: "bg-red-50 text-red-700 border-red-200",
  BLOCKED: "bg-red-50 text-red-700 border-red-200",
  REJECTED: "bg-red-50 text-red-700 border-red-200",
  OFFLINE: "bg-red-50 text-red-700 border-red-200",
  INSUFFICIENT_FUNDS: "bg-red-50 text-red-700 border-red-200",
  // neutral
  CANCELLED: "bg-slate-100 text-slate-600 border-slate-200",
  CLOSED: "bg-slate-100 text-slate-600 border-slate-200",
  INACTIVE: "bg-slate-100 text-slate-600 border-slate-200",
  TERMINATED: "bg-slate-100 text-slate-600 border-slate-200",
  REVOKED: "bg-slate-100 text-slate-600 border-slate-200",
  DEACTIVATED: "bg-slate-100 text-slate-600 border-slate-200",
  DRAFT: "bg-slate-100 text-slate-600 border-slate-200",
  GENERATED: "bg-slate-100 text-slate-600 border-slate-200",
  STOPPED: "bg-slate-100 text-slate-600 border-slate-200",
  LOW: "bg-slate-100 text-slate-600 border-slate-200",
  AVAILABLE: "bg-slate-100 text-slate-600 border-slate-200",
  PURCHASED: "bg-sky-50 text-sky-700 border-sky-200",
  NOT_APPLICABLE: "bg-slate-100 text-slate-600 border-slate-200",
};

export function statusClass(status: string | null | undefined): string {
  if (!status) return STATUS_STYLES.DEFAULT;
  return STATUS_STYLES[status] ?? "bg-slate-100 text-slate-600 border-slate-200";
}
