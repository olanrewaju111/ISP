"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { naira, fmtDateTime } from "@/lib/format";
import { clearStaffFundingIntent, readStaffFundingIntent, writeStaffFundingIntent } from "@/lib/staff-funding-intent-storage";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { Wallet, RefreshCcw, Landmark, CheckCircle2, XCircle, Search, ExternalLink, ShieldCheck, FileText, Undo2, ChevronDown, ChevronUp } from "lucide-react";

type ProviderConfig = { code: string; label: string; real: boolean; mode: string; configured: boolean; hint?: string };

type WalletRow = {
  id: string; balanceNaira: number; status: string; accountId: string; accountNumber: string;
  customer: string; customerCode: string; type: string; area?: string;
  totalFundedNaira: number; totalSpentNaira: number; updatedAt: string;
};
type WalletsData = { liabilitiesNaira: number; totalFundedNaira: number; totalSpentNaira: number; wallets: WalletRow[] };
type WalletDetail = {
  wallet: WalletRow & { ledger: any[]; payments: any[]; account: any };
};
type PaymentRow = {
  id: string; reference: string; provider: string; providerRef?: string;
  customer: string; customerCode: string; amountNaira: number; capturedAmountNaira?: number;
  refundedAmountNaira?: number; refundReservedAmountNaira?: number; purpose: string; status: string;
  failureReason?: string; initiatedAt: string; confirmedAt?: string; walletBalanceNaira?: number | null;
};
// §34 round 3: folded-in staff receipt — one payment's money-proof (FUND-/REF-
// ledger rows for THIS payment only) fetched on demand from /api/payments/[id].
type StaffPaymentReceipt = {
  payment: {
    id: string; reference: string; provider: string; providerRef: string | null;
    amountNaira: number; capturedAmountNaira: number; refundedAmountNaira: number; refundReservedAmountNaira: number;
    currency: string; purpose: string; status: string;
    failureReason: string | null; initiatedAt: string; confirmedAt: string | null;
    customer: string; customerCode: string; accountNumber: string; linkedToWallet: boolean;
  };
  ledger: { reference: string; direction: string; amountNaira: number; type: string; note: string | null; createdAt: string }[];
  ledgerTruncated: boolean;
  serviceEnforcement: {
    id: string; refundReference: string; status: string; attempts: number; maxAttempts: number;
    nextAttemptAt: string; lastAttemptAt: string | null; resolvedAt: string | null;
    lastError: string | null; updatedAt: string;
  }[];
  refunds: {
    id: string; reference: string; amountNaira: number; destination: string; status: string;
    provider: string; reason: string; failureReason: string | null; manualReference: string | null;
    events: { eventType: string; source: string; detail: string | null; createdAt: string }[];
  }[];
};

type InvoiceRow = {
  id: string; reference: string; amountNaira: number; status: string; customer: string;
  customerCode: string; accountNumber: string; customerAccountId: string;
  subscriptionId?: string | null; description?: string | null; issuedAt: string;
  dueAt?: string | null; paidAt?: string | null; settledBy?: string | null;
};

export function FinanceView({ me }: ViewProps) {
  const [wallets, setWallets] = useState<WalletsData | null>(null);
  const [payments, setPayments] = useState<PaymentRow[] | null>(null);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [q, setQ] = useState("");
  const [searchQ, setSearchQ] = useState("");
  const [detailTarget, setDetailTarget] = useState<WalletRow | null>(null);
  const [detail, setDetail] = useState<WalletDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [fundFor, setFundFor] = useState<WalletRow | null>(null);
  const [payInitOpen, setPayInitOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [invoices, setInvoices] = useState<InvoiceRow[] | null>(null);
  const [invoicesLoading, setInvoicesLoading] = useState(true);
  const [invoicesError, setInvoicesError] = useState<string | null>(null);
  const [invoiceOpen, setInvoiceOpen] = useState(false);
  const [refundFor, setRefundFor] = useState<PaymentRow | null>(null);
  const [reconcileFor, setReconcileFor] = useState<StaffPaymentReceipt["refunds"][number] | null>(null);
  const [confirmPay, setConfirmPay] = useState<{ payment: PaymentRow; outcome: "SUCCESSFUL" | "FAILED" } | null>(null);
  // §34 round 3 — folded-in payment receipt state (tri-state + stale guard,
  // same pattern as the portal receipt): one receipt open at a time, fetched
  // fresh on every expand so the rows always reflect the current ledger.
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const receiptIdRef = useRef<string | null>(null);
  const [receipt, setReceipt] = useState<StaffPaymentReceipt | null>(null);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [voidInvoice, setVoidInvoice] = useState<InvoiceRow | null>(null);
  const [voidBusy, setVoidBusy] = useState(false);

  const canFund = me.permissions.includes("*") || me.permissions.includes("finance.fund");
  const canConfirm = me.permissions.includes("*") || me.permissions.includes("finance.confirm");
  const canRefund = me.permissions.includes("*") || me.permissions.includes("finance.refund");
  const canInvoice = me.permissions.includes("*") || me.permissions.includes("finance.invoice");

  // Payment action header count is dynamic (simulated callback + refund columns are
  // permission-gated) — loading/empty rows must span the real width.
  const payCols = 6 + (canConfirm ? 1 : 0) + (canRefund ? 1 : 0);
  const invoiceCols = canInvoice ? 7 : 6;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [w, p, cfg] = await Promise.all([
        api<WalletsData>(`/api/wallets${searchQ ? `?q=${encodeURIComponent(searchQ)}` : ""}`),
        api<{ payments: PaymentRow[] }>("/api/payments"),
        api<{ providers: ProviderConfig[] }>("/api/payments/config").catch(() => null),
      ]);
      setWallets(w);
      setPayments(p.payments);
      if (cfg) setProviders(cfg.providers);
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load finance data");
    } finally {
      setLoading(false);
    }
    // Invoices load independently — a failure must never render the empty state.
    setInvoicesLoading(true);
    if (canInvoice) {
      try {
        const inv = await api<{ invoices: InvoiceRow[] }>("/api/invoices");
        setInvoices(inv.invoices);
        setInvoicesError(null);
      } catch (e) {
        setInvoicesError(e instanceof Error ? e.message : "Failed to load invoices");
      } finally {
        setInvoicesLoading(false);
      }
    } else {
      setInvoicesLoading(false);
    }
  }, [searchQ, canInvoice]);

  useEffect(() => { load(); }, [load]);

  // Dialog opens IMMEDIATELY with the row we already have; the detail fetch is
  // try/caught so a failure shows an ErrorNote inside the open dialog, never a
  // silent empty state or an unhandled rejection.
  const openDetail = async (w: WalletRow) => {
    setDetailTarget(w);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      setDetail(await api<WalletDetail>(`/api/wallets/${w.id}`));
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : "Failed to load wallet detail");
    } finally {
      setDetailLoading(false);
    }
  };

  // §34 round 3 — receipt toggle with a stale-response guard: a slow reply for
  // a row the clerk already collapsed (or switched away from) must never paint
  // another payment's money-proof into the open row.
  const openReceipt = async (id: string) => {
    if (receiptId === id) {
      receiptIdRef.current = null;
      setReceiptId(null);
      setReceipt(null);
      setReceiptError(null);
      return;
    }
    receiptIdRef.current = id;
    setReceiptId(id);
    setReceipt(null);
    setReceiptError(null);
    setReceiptLoading(true);
    try {
      const d = await api<StaffPaymentReceipt>(`/api/payments/${id}`);
      if (receiptIdRef.current !== id) return; // clerk moved on meanwhile
      setReceipt(d);
    } catch (e) {
      if (receiptIdRef.current !== id) return;
      setReceiptError(e instanceof Error ? e.message : "Could not load the receipt");
    } finally {
      if (receiptIdRef.current === id) setReceiptLoading(false);
    }
  };


  const retryEnforcement = async (jobId: string) => {
    try {
      await post("/api/payments/refund/enforcement/retry", {
        jobId,
        reason: "Finance operator requested a retry after reviewing NAS readiness.",
      });
      toast.success("Disconnect job returned to the retry queue");
      if (receiptId) {
        const d = await api<StaffPaymentReceipt>(`/api/payments/${receiptId}`);
        setReceipt(d);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not retry disconnect");
    }
  };

  const confirmPayment = async (reference: string, outcome: "SUCCESSFUL" | "FAILED") => {
    try {
      const res = await post<{ payment: any; deduplicated?: boolean; walletBalanceNaira?: number }>("/api/payments/confirm", { reference, outcome });
      if (res.deduplicated) {
        toast.info(`Callback deduplicated — payment already ${res.payment.status.toLowerCase()}`);
      } else if (outcome === "SUCCESSFUL") {
        toast.success(`Provider callback verified — wallet credited, balance ${naira(res.walletBalanceNaira ?? 0, false)}`);
      } else {
        toast.warning(`Payment marked ${outcome.toLowerCase()}`);
      }
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Callback failed");
    }
  };

  const runConfirmPay = async () => {
    if (!confirmPay) return;
    setPayBusy(true);
    try {
      await confirmPayment(confirmPay.payment.reference, confirmPay.outcome);
      setConfirmPay(null);
    } finally {
      setPayBusy(false);
    }
  };

  const runVoidInvoice = async () => {
    if (!voidInvoice) return;
    setVoidBusy(true);
    try {
      await patch("/api/invoices", { invoiceId: voidInvoice.id, action: "VOID" });
      toast.success(`${voidInvoice.reference} voided`);
      setVoidInvoice(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Void failed");
    } finally {
      setVoidBusy(false);
    }
  };

  const pendingPayments = payments?.filter((p) => ["PENDING", "INITIATED"].includes(p.status)) ?? [];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Wallet liabilities" value={wallets ? naira(wallets.liabilitiesNaira, false) : "—"} sub="customer balances held" />
        <StatCard label="Total funded" value={wallets ? naira(wallets.totalFundedNaira, false) : "—"} accent="text-emerald-700" />
        <StatCard label="Total spent" value={wallets ? naira(wallets.totalSpentNaira, false) : "—"} />
        <StatCard label="Awaiting callback" value={pendingPayments.length} sub="provider confirmations" accent="text-amber-600" />
      </div>

      <Tabs defaultValue="payments">
        <TabsList>
          <TabsTrigger value="payments">Payments (FR-PAY)</TabsTrigger>
          <TabsTrigger value="invoices">Invoices</TabsTrigger>
          <TabsTrigger value="wallets">Wallets &amp; ledger (FR-WAL)</TabsTrigger>
        </TabsList>

        <TabsContent value="payments" className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
            <span className="text-xs text-muted-foreground">
              Only verified provider callbacks move money — client messages are never trusted
            </span>
            {canFund ? (
              <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setPayInitOpen(true)}>
                <Landmark className="h-4 w-4" /> Initiate payment
              </Button>
            ) : null}
          </div>
          {loadError ? (
            <div className="flex items-center gap-3">
              <div className="flex-1"><ErrorNote message="Couldn't load payments — check your connection and try again." /></div>
              <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {providers.map((p) => (
              <span key={p.code} className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium" title={p.hint ?? p.label}>
                {p.real ? <ShieldCheck className={`h-3.5 w-3.5 ${p.configured ? "text-emerald-600" : "text-amber-500"}`} /> : <span className="h-2 w-2 rounded-full bg-slate-400" />}
                {p.label}
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${p.mode === "LIVE" ? "bg-emerald-100 text-emerald-700" : p.mode === "TEST" ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-500"}`}>
                  {p.configured ? p.mode : "NOT CONFIGURED"}
                </span>
              </span>
            ))}
            <span className="text-[11px] text-muted-foreground self-center">webhook: POST /api/payments/flutterwave/webhook (verif-hash verified)</span>
          </div>
          <div className="rounded-xl border bg-white shadow-sm">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Reference</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Timeline</TableHead>
                  <TableHead>Status</TableHead>
                  {canConfirm ? <TableHead className="text-right">Simulate callback</TableHead> : null}
                  {canRefund ? <TableHead className="text-right">Refund</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow><TableCell colSpan={payCols}><Spinner /></TableCell></TableRow>
                ) : !payments?.length ? (
                  <TableRow><TableCell colSpan={payCols}><EmptyState title="No payments" /></TableCell></TableRow>
                ) : payments.map((p) => (
                  <Fragment key={p.id}>
                    <TableRow className={receiptId === p.id ? "bg-slate-50/60" : undefined}>
                      <TableCell>
                        <button type="button" className="flex w-full items-center gap-1.5 text-left" onClick={() => void openReceipt(p.id)} aria-expanded={receiptId === p.id} title="Toggle receipt — ledger rows for this payment">
                          <span className="min-w-0">
                            <span className="flex items-center gap-1 font-medium text-slate-800">{p.reference} {receiptId === p.id ? <ChevronUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}</span>
                            <span className="block text-[10px] text-muted-foreground">{p.providerRef}</span>
                          </span>
                        </button>
                      </TableCell>
                      <TableCell className="text-sm">{p.customer}</TableCell>
                      <TableCell className="text-sm">{p.provider.replace(/_/g, " ")}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{naira(p.amountNaira, false)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {fmtDateTime(p.initiatedAt)}{p.confirmedAt ? ` → ${fmtDateTime(p.confirmedAt)}` : ""}
                        {p.failureReason ? <p className="text-[10px] text-red-600">{p.failureReason}</p> : null}
                      </TableCell>
                      <TableCell><StatusBadge status={p.status} /></TableCell>
                      {canConfirm ? (
                        <TableCell className="text-right">
                          {["PENDING", "INITIATED"].includes(p.status) ? (
                            p.provider === "FLUTTERWAVE" ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-600" title="Real Flutterwave payments settle only through the verified webhook">
                                <ShieldCheck className="h-3.5 w-3.5" /> awaiting webhook
                              </span>
                            ) : (
                              <div className="flex justify-end gap-1.5">
                                <Button size="sm" className="h-7 bg-emerald-600 hover:bg-emerald-700" onClick={() => setConfirmPay({ payment: p, outcome: "SUCCESSFUL" })}>
                                  <CheckCircle2 className="h-3.5 w-3.5" /> Confirm
                                </Button>
                                <Button size="sm" variant="outline" className="h-7 border-red-200 text-red-600 hover:bg-red-50" onClick={() => setConfirmPay({ payment: p, outcome: "FAILED" })}>
                                  <XCircle className="h-3.5 w-3.5" /> Fail
                                </Button>
                              </div>
                            )
                          ) : <span className="text-xs text-muted-foreground">final</span>}
                        </TableCell>
                      ) : null}
                      {canRefund ? (
                        <TableCell className="text-right">
                          {(p.status === "SUCCESSFUL" || (p.status === "FAILED" && (p.capturedAmountNaira ?? 0) > 0)) ? (
                            <Button size="sm" variant="outline" className="h-7 border-amber-200 text-amber-700 hover:bg-amber-50" title={p.status === "FAILED" ? "Reconcile a verified captured-amount mismatch" : "Start a captured-payment refund"} onClick={() => setRefundFor(p)}>
                              <Undo2 className="h-3.5 w-3.5" /> Refund
                            </Button>
                          ) : null}
                        </TableCell>
                      ) : null}
                    </TableRow>
                    {receiptId === p.id ? (
                      <TableRow className="hover:bg-transparent">
                        <TableCell colSpan={payCols} className="border-t-0 bg-slate-50 p-0">
                          <div className="px-4 py-3 text-xs">
                            {receiptLoading ? (
                              <Spinner label="Loading receipt..." />
                            ) : receiptError ? (
                              <div className="space-y-2">
                                <ErrorNote message={receiptError} />
                                <Button variant="outline" size="sm" onClick={() => void openReceipt(p.id)}><RefreshCcw className="mr-1.5 h-3.5 w-3.5" /> Retry</Button>
                              </div>
                            ) : receipt && receipt.payment.id === p.id ? (
                              <div className="space-y-2">
                                <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                                  <span className="text-muted-foreground">Provider reference</span><span className="font-mono">{receipt.payment.providerRef ?? "—"}</span>
                                  <span className="text-muted-foreground">Customer</span><span>{receipt.payment.customer} ({receipt.payment.customerCode})</span>
                                  <span className="text-muted-foreground">Account</span><span>{receipt.payment.accountNumber}</span>
                                  <span className="text-muted-foreground">Currency</span><span>{receipt.payment.currency}</span>
                                  <span className="text-muted-foreground">Captured</span><span>{naira(receipt.payment.capturedAmountNaira, false)}</span>
                                  <span className="text-muted-foreground">Refunded / reserved</span><span>{naira(receipt.payment.refundedAmountNaira, false)} / {naira(receipt.payment.refundReservedAmountNaira, false)}</span>
                                  <span className="text-muted-foreground">Purpose</span><span>{receipt.payment.purpose.replace(/_/g, " ").toLowerCase()}</span>
                                  <span className="text-muted-foreground">Initiated</span><span>{fmtDateTime(receipt.payment.initiatedAt)}</span>
                                  <span className="text-muted-foreground">Confirmed</span><span>{receipt.payment.confirmedAt ? fmtDateTime(receipt.payment.confirmedAt) : "not yet"}</span>
                                  <span className="text-muted-foreground">Status</span><span><StatusBadge status={receipt.payment.status} /></span>
                                </div>
                                {receipt.payment.failureReason ? <p className="text-red-600">Provider note: {receipt.payment.failureReason}</p> : null}
                                {receipt.refunds?.length ? (
                                  <div className="space-y-2">
                                    <p className="font-semibold text-slate-700">Refund lifecycle</p>
                                    {receipt.refunds.map((refund) => (
                                      <div key={refund.id} className="rounded border bg-white p-2 text-xs space-y-1">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <span className="font-mono">{refund.reference} · {naira(refund.amountNaira, false)} · {refund.destination}</span>
                                          <span className="font-semibold">{refund.status}</span>
                                        </div>
                                        <p>{refund.reason}</p>
                                        {refund.failureReason ? <p className="text-amber-700">{refund.failureReason}</p> : null}
                                        {refund.events.map((event, index) => (
                                          <p key={index} className="text-muted-foreground">{fmtDateTime(event.createdAt)} · {event.eventType} · {event.detail ?? event.source}</p>
                                        ))}
                                        {canRefund && ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW"].includes(refund.status) ? (
                                          <Button size="sm" variant="outline" onClick={() => setReconcileFor(refund)}>Reconcile evidence</Button>
                                        ) : null}
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                                {receipt.serviceEnforcement?.length ? (
                                  <div className="space-y-2 rounded border border-amber-200 bg-amber-50 p-2">
                                    <p className="font-semibold text-amber-900">Hotspot service enforcement</p>
                                    {receipt.serviceEnforcement.map((job) => (
                                      <div key={job.id} className="rounded border bg-white p-2 space-y-1">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <span className="font-mono">{job.refundReference}</span>
                                          <span className="font-semibold">{job.status}</span>
                                        </div>
                                        <p className="text-muted-foreground">Attempts {job.attempts}/{job.maxAttempts} · next retry {fmtDateTime(job.nextAttemptAt)}</p>
                                        {job.resolvedAt ? <p className="text-emerald-700">NAS enforcement confirmed {fmtDateTime(job.resolvedAt)}</p> : null}
                                        {job.lastError ? <p className="text-red-700">{job.lastError}</p> : null}
                                        {job.status === "ESCALATED" ? (
                                          <div className="space-y-1">
                                            <p className="font-medium text-red-700">Manual network operations intervention required.</p>
                                            {canRefund ? <Button size="sm" variant="outline" onClick={() => void retryEnforcement(job.id)}>Retry disconnect</Button> : null}
                                          </div>
                                        ) : null}
                                      </div>
                                    ))}
                                    <p className="text-[11px] text-amber-900">A confirmed refund does not itself prove the hotspot session ended. Only a real NAS acknowledgement or verified session absence closes this work item.</p>
                                  </div>
                                ) : null}
                                {receipt.ledger.length > 0 ? (
                                  <div className="space-y-1">
                                    <p className="font-semibold text-slate-700">Wallet ledger rows for this payment</p>
                                    {receipt.ledgerTruncated ? (
                                      <p className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-amber-800">
                                        Showing the first {receipt.ledger.length} rows — more ledger entries exist for this payment.
                                      </p>
                                    ) : null}
                                    <ul className="space-y-1">
                                      {receipt.ledger.map((l) => (
                                        <li key={l.reference} className="flex items-center justify-between gap-2 rounded border bg-white px-2 py-1">
                                          <span className="font-mono">{l.reference}</span>
                                          <span className="text-muted-foreground">{l.direction === "CREDIT" ? "+" : "−"}{naira(l.amountNaira, false)} · {l.type} · {fmtDateTime(l.createdAt)}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                ) : (
                                  <p className="text-muted-foreground">{receipt.payment.purpose.startsWith("VOUCHER_PURCHASE")
                                    ? "Direct portal voucher sale — this payment settles as a sale, not a wallet funding, so no FUND-/REF- ledger rows exist by design; the voucher activation record is the sale's money-proof."
                                    : receipt.payment.linkedToWallet
                                      ? "No FUND-/REF- ledger row yet — funding settlements and refunds appear here."
                                      : "This payment is not linked to a wallet record — it was recorded before wallet-linked receipts existed, so no ledger rows can be shown for it."}</p>
                                )}
                              </div>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          </div>
        </TabsContent>

        <TabsContent value="invoices" className="mt-3 space-y-3">
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
            <span className="text-xs text-muted-foreground">Commercial documents — wallet settlement debits the full amount or nothing; external settlement is recorded, audited</span>
            {canInvoice ? (
              <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setInvoiceOpen(true)}>
                <FileText className="h-4 w-4" /> Issue invoice
              </Button>
            ) : null}
          </div>
          <div className="rounded-xl border bg-white shadow-sm">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Reference</TableHead><TableHead>Customer</TableHead>
                  <TableHead className="text-right">Amount</TableHead><TableHead>Issued</TableHead>
                  <TableHead>Due</TableHead><TableHead>Status</TableHead>
                  {canInvoice ? <TableHead className="text-right">Actions</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoicesLoading ? (
                  <TableRow><TableCell colSpan={invoiceCols}><Spinner /></TableCell></TableRow>
                ) : invoicesError ? (
                  <TableRow>
                    <TableCell colSpan={invoiceCols}>
                      <div className="flex items-center gap-3">
                        <div className="flex-1"><ErrorNote message={`Couldn't load invoices — ${invoicesError}`} /></div>
                        <Button size="sm" variant="outline" onClick={load}>Retry</Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : !invoices?.length ? (
                  <TableRow><TableCell colSpan={invoiceCols}><EmptyState title="No invoices issued yet" hint="Issue invoices from the finance console; they notify the customer" /></TableCell></TableRow>
                ) : invoices.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell>
                      <p className="font-medium text-slate-800">{i.reference}</p>
                      {i.description ? <p className="text-[10px] text-muted-foreground">{i.description}</p> : null}
                    </TableCell>
                    <TableCell className="text-sm">{i.customer}<p className="text-xs text-muted-foreground">{i.accountNumber}</p></TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{naira(i.amountNaira, false)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{fmtDateTime(i.issuedAt)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{i.dueAt ? fmtDateTime(i.dueAt) : "—"}</TableCell>
                    <TableCell>
                      <StatusBadge status={i.status} />
                      {i.settledBy ? <p className="mt-0.5 text-[10px] text-muted-foreground">via {i.settledBy}</p> : null}
                    </TableCell>
                    {canInvoice ? (
                      <TableCell className="text-right">
                        {i.status === "ISSUED" ? (
                          <div className="flex justify-end gap-1.5">
                            <Button size="sm" className="h-7 bg-emerald-600 hover:bg-emerald-700" title="Settle from the customer wallet (atomic debit)"
                              onClick={async () => {
                                try {
                                  await patch("/api/invoices", { invoiceId: i.id, action: "MARK_PAID", method: "WALLET" });
                                  toast.success(`${i.reference} settled from wallet (audited)`);
                                  load();
                                } catch (e) { toast.error(e instanceof Error ? e.message : "Settle failed"); }
                              }}>Wallet</Button>
                            <Button size="sm" variant="outline" className="h-7" title="Record external settlement"
                              onClick={async () => {
                                try {
                                  await patch("/api/invoices", { invoiceId: i.id, action: "MARK_PAID", method: "EXTERNAL" });
                                  toast.success(`${i.reference} marked paid externally (audited)`);
                                  load();
                                } catch (e) { toast.error(e instanceof Error ? e.message : "Settle failed"); }
                              }}>External</Button>
                            <Button size="sm" variant="outline" className="h-7 border-red-200 text-red-600 hover:bg-red-50"
                              onClick={() => setVoidInvoice(i)}>Void</Button>
                          </div>
                        ) : null}
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </TabsContent>

        <TabsContent value="wallets" className="mt-3 space-y-3">
          <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); setSearchQ(q); }}>
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} className="pl-8" placeholder="Customer or account number..."
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); setSearchQ(q); } }} />
            </div>
            <span className="text-xs text-muted-foreground">Wallet balances are separate from data entitlements</span>
          </form>
          {loadError ? (
            <div className="flex items-center gap-3">
              <div className="flex-1"><ErrorNote message="Couldn't load wallets — check your connection and try again." /></div>
              <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
            </div>
          ) : null}
          <div className="rounded-xl border bg-white shadow-sm">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Account</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead className="text-right">Balance</TableHead>
                  <TableHead className="text-right">Funded</TableHead>
                  <TableHead className="text-right">Spent</TableHead>
                  {canFund ? <TableHead className="text-right">Actions</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow><TableCell colSpan={canFund ? 6 : 5}><Spinner /></TableCell></TableRow>
                ) : !wallets?.wallets.length ? (
                  <TableRow><TableCell colSpan={canFund ? 6 : 5}><EmptyState title="No wallets" /></TableCell></TableRow>
                ) : wallets.wallets.map((w) => (
                  <TableRow key={w.id} className="cursor-pointer hover:bg-slate-50"
                    tabIndex={0}
                    aria-label={`Open wallet detail for ${w.customer}`}
                    onClick={() => openDetail(w)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(w); } }}>
                    <TableCell className="text-sm font-medium text-slate-800">{w.accountNumber}</TableCell>
                    <TableCell>
                      <p className="text-sm">{w.customer}</p>
                      <p className="text-xs text-muted-foreground">{w.customerCode} · {w.type} · {w.area ?? "—"}</p>
                    </TableCell>
                    <TableCell className="text-right text-sm font-semibold tabular-nums">{naira(w.balanceNaira, false)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums text-emerald-700">{naira(w.totalFundedNaira, false)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{naira(w.totalSpentNaira, false)}</TableCell>
                    {canFund ? (
                      <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                        <Button size="sm" variant="outline" className="h-7 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                          onClick={() => setFundFor(w)}>
                          <Wallet className="h-3.5 w-3.5" /> Credit
                        </Button>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </TabsContent>
      </Tabs>

      {/* Wallet detail with ledger — opens instantly on click, fetches in place */}
      <Dialog open={!!detailTarget} onOpenChange={(v) => { if (!v) setDetailTarget(null); }}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{detailTarget ? `${detailTarget.accountNumber} — ${detailTarget.customer}` : "Wallet detail"}</DialogTitle>
          </DialogHeader>
          {detailError && !detail ? (
            <div className="space-y-3">
              <ErrorNote message={detailError} />
              <Button variant="outline" disabled={detailLoading} onClick={() => detailTarget && openDetail(detailTarget)}>
                {detailLoading ? "Retrying..." : "Retry"}
              </Button>
            </div>
          ) : detail ? (
            <div className="max-h-[60vh] space-y-3 overflow-y-auto">
              <div className="grid grid-cols-3 gap-2 text-xs">
                <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Balance</p><p className="mt-0.5 font-semibold">{naira(detail.wallet.balanceNaira, false)}</p></div>
                <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Funded</p><p className="mt-0.5 font-semibold">{naira(detail.wallet.totalFundedNaira, false)}</p></div>
                <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Spent</p><p className="mt-0.5 font-semibold">{naira(detail.wallet.totalSpentNaira, false)}</p></div>
              </div>
              <p className="text-xs font-semibold text-slate-700">Ledger — append-only (financial records never overwritten)</p>
              <ul className="divide-y rounded-lg border">
                {detail.wallet.ledger.map((l: any) => (
                  <li key={l.id} className="flex items-center justify-between px-3 py-2">
                    <div>
                      <p className="text-xs font-medium text-slate-700">{l.type.replace(/_/g, " ")} <span className="text-muted-foreground">· {l.reference}</span></p>
                      <p className="text-[10px] text-muted-foreground">{fmtDateTime(l.createdAt)}{l.note ? ` · ${l.note}` : ""}</p>
                    </div>
                    <div className="text-right">
                      <p className={`text-xs font-semibold tabular-nums ${l.direction === "CREDIT" ? "text-emerald-700" : "text-red-600"}`}>
                        {l.direction === "CREDIT" ? "+" : "−"}{naira(l.amount)}
                      </p>
                      <p className="text-[10px] text-muted-foreground">bal {naira(l.balanceAfter)}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <Spinner label="Loading wallet detail..." />
          )}
        </DialogContent>
      </Dialog>

      <FundDialog wallet={fundFor} onClose={() => setFundFor(null)} onDone={() => { setFundFor(null); load(); }} />
      <InitiatePaymentDialog open={payInitOpen} onClose={() => setPayInitOpen(false)} onDone={() => { setPayInitOpen(false); load(); }} providers={providers} />
      <RefundDialog payment={refundFor} onClose={() => setRefundFor(null)} onDone={() => { setRefundFor(null); load(); }} />
      <RefundReconcileDialog
        refund={reconcileFor}
        onClose={() => setReconcileFor(null)}
        onDone={() => {
          setReconcileFor(null);
          receiptIdRef.current = null;
          setReceiptId(null);
          setReceipt(null);
          load();
        }}
      />
      <IssueInvoiceDialog open={invoiceOpen} onClose={() => setInvoiceOpen(false)} onDone={() => { setInvoiceOpen(false); load(); }} />

      {/* Payment confirm / fail (FR-PAY-002/003) — money moves only on explicit confirmation */}
      <ConfirmActionDialog
        open={!!confirmPay}
        onOpenChange={(v) => { if (!v) setConfirmPay(null); }}
        title={confirmPay?.outcome === "SUCCESSFUL" ? "Confirm payment" : "Mark payment failed"}
        body={confirmPay
          ? confirmPay.outcome === "SUCCESSFUL"
            ? `${naira(confirmPay.payment.amountNaira, false)} will be credited to ${confirmPay.payment.customer}'s wallet. This is audited and cannot be undone.`
            : `Marks payment ${confirmPay.payment.reference} as failed. The customer keeps their current wallet balance.`
          : ""}
        confirmLabel={confirmPay?.outcome === "SUCCESSFUL" ? "Confirm & credit" : "Mark failed"}
        destructive={confirmPay?.outcome === "FAILED"}
        busy={payBusy}
        onConfirm={runConfirmPay}
      />

      {/* Void invoice (BR-012: commercial documents are never deleted) */}
      <ConfirmActionDialog
        open={!!voidInvoice}
        onOpenChange={(v) => { if (!v) setVoidInvoice(null); }}
        title="Void invoice"
        body={voidInvoice ? `Voids invoice ${voidInvoice.reference} — it becomes unpaid again` : ""}
        confirmLabel="Void invoice"
        destructive
        busy={voidBusy}
        onConfirm={runVoidInvoice}
      />
    </div>
  );
}

/** Refund request dialog — explicit destination and stable idempotency across retries. */
function RefundDialog({ payment, onClose, onDone }: { payment: PaymentRow | null; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [destination, setDestination] = useState<"WALLET" | "ORIGINAL_METHOD">("ORIGINAL_METHOD");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (payment) {
      setAmount("");
      setReason("");
      setDestination("ORIGINAL_METHOD");
      setIdempotencyKey(crypto.randomUUID().replace(/-/g, ""));
      setError(null);
    }
  }, [payment]);
  if (!payment) return null;

  const isPortalSale = payment.purpose.startsWith("VOUCHER_PURCHASE:");
  const isCapturedMismatch = payment.status === "FAILED" && (payment.capturedAmountNaira ?? 0) > 0;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ refund: { reference: string; status: string }; message: string }>("/api/payments/refund", {
        paymentId: payment.id, ...(amount.trim() ? { amountNaira: Number(amount) } : {}), reason, destination, idempotencyKey,
      });
      if (res.refund.status === "CONFIRMED") toast.success(res.message);
      else toast.warning(res.message);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Refund request failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!payment} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Refund payment {payment.reference} — {payment.customer}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            A provider submission is not proof of repayment. External refunds remain reserved until staff reconcile evidence. Wallet refunds are credited atomically.
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="refund-destination">Refund destination</Label>
            <Select value={destination} onValueChange={(v) => setDestination(v as "WALLET" | "ORIGINAL_METHOD")}>
              <SelectTrigger id="refund-destination"><SelectValue /></SelectTrigger>
              <SelectContent>
                {!isPortalSale && !isCapturedMismatch ? <SelectItem value="WALLET">Customer wallet (instant internal credit)</SelectItem> : null}
                <SelectItem value="ORIGINAL_METHOD">Original payment method / manual reconciliation</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="refund-amount">Refund amount in ₦</Label>
            <Input id="refund-amount" type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={isPortalSale || isCapturedMismatch} placeholder="Leave blank for full remaining captured amount" />
            {isCapturedMismatch ? <p className="text-xs text-amber-700">Provider-confirmed captured amount: {naira(payment.capturedAmountNaira ?? 0, false)}. This case requires a full original-method refund; the payment was not credited to a wallet.</p> : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="refund-reason">Reason (audited)</Label>
            <Input id="refund-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Service outage compensation" />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !reason.trim() || !idempotencyKey} onClick={submit}>
            {busy ? "Submitting..." : "Submit refund"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Staff evidence capture for provider/manual refund reconciliation. */
function RefundReconcileDialog({ refund, onClose, onDone }: { refund: StaffPaymentReceipt["refunds"][number] | null; onClose: () => void; onDone: () => void }) {
  const [action, setAction] = useState<"CONFIRM" | "FAIL">("CONFIRM");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (refund) { setAction("CONFIRM"); setEvidenceReference(""); setNote(""); setError(null); } }, [refund]);
  if (!refund) return null;
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await post("/api/payments/refund/reconcile", { refundId: refund.id, action, evidenceReference, note });
      toast.success(action === "CONFIRM" ? "Refund reconciliation confirmed" : "Refund marked failed; reservation released");
      onDone();
    } catch (e) { setError(e instanceof Error ? e.message : "Reconciliation failed"); }
    finally { setBusy(false); }
  };
  return (
    <Dialog open={!!refund} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Reconcile {refund.reference}</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <p>{naira(refund.amountNaira, false)} · {refund.destination} · {refund.status}</p>
          <div className="space-y-1.5">
            <Label>Outcome</Label>
            <Select value={action} onValueChange={(v) => setAction(v as "CONFIRM" | "FAIL")}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="CONFIRM">Confirm funds returned</SelectItem><SelectItem value="FAIL">Confirm refund failed</SelectItem></SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Provider / bank evidence reference {action === "CONFIRM" ? "(required)" : "(optional)"}</Label>
            <Input value={evidenceReference} onChange={(e) => setEvidenceReference(e.target.value)} maxLength={128} />
          </div>
          <div className="space-y-1.5">
            <Label>Evidence / reconciliation note (minimum 12 characters)</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          </div>
          {action === "CONFIRM" ? <p className="text-amber-700">Only confirm after independently verifying the provider/bank statement. Portal vouchers are revoked on confirmation.</p> : null}
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={busy || note.trim().length < 12 || (action === "CONFIRM" && !evidenceReference.trim())} onClick={submit}>{busy ? "Saving..." : "Record reconciliation"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Invoice issue dialog (finance.invoice). */
function IssueInvoiceDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [accountId, setAccountId] = useState("");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optsError, setOptsError] = useState<string | null>(null);

  const loadOptions = useCallback(() => {
    setOptsError(null);
    api<{ customers: any[] }>("/api/customers?pageSize=100").then((d) =>
      setAccounts(d.customers.map((c) => ({ id: c.accountId, label: `${c.name} (${c.accountNumber})` }))),
    ).catch(() => setOptsError("Couldn't load options"));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadOptions();
  }, [open, loadOptions]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ reference: string }>("/api/invoices", {
        customerAccountId: accountId, amountNaira: Number(amount), description,
      });
      toast.success(`Invoice ${res.reference} issued and customer notified`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Issue failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Issue invoice</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="invoice-customer">Customer account</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={accountId} onValueChange={setAccountId}>
              <SelectTrigger id="invoice-customer"><SelectValue placeholder="Select account" /></SelectTrigger>
              <SelectContent className="max-h-56">
                {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invoice-amount">Amount (₦)</Label>
            <Input id="invoice-amount" type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invoice-description">Description</Label>
            <Input id="invoice-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Installation fee — October" />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !accountId || !amount} onClick={submit}>
            {busy ? "Issuing..." : "Issue"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FundDialog({ wallet, onClose, onDone }: { wallet: WalletRow | null; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState("");
  const [type, setType] = useState("FUNDING");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!wallet) return null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ balanceNaira: number }>("/api/wallets", {
        walletId: wallet.id, amountNaira: Number(amount), type, note,
      });
      toast.success(`Wallet credited — new balance ${naira(res.balanceNaira, false)}`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Credit failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!wallet} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Credit wallet — {wallet.customer} ({wallet.accountNumber})</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="fund-amount">Amount (₦)</Label>
            <Input id="fund-amount" type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="15000" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="fund-type">Type (permission-gated, audited)</Label>
            <Select value={type} onValueChange={setType}>
              <SelectTrigger id="fund-type"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="FUNDING">Funding (manual credit)</SelectItem>
                <SelectItem value="ADJUSTMENT">Adjustment (correction)</SelectItem>
                <SelectItem value="REFUND">Refund</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="fund-note">Note</Label>
            <Input id="fund-note" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !amount} onClick={submit}>
            {busy ? "Crediting..." : "Credit wallet"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InitiatePaymentDialog({ open, onClose, onDone, providers }: { open: boolean; onClose: () => void; onDone: () => void; providers: ProviderConfig[] }) {
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [accountId, setAccountId] = useState("");
  const [amount, setAmount] = useState("");
  const [provider, setProvider] = useState("FLUTTERWAVE");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const fundingIntentRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const [optsError, setOptsError] = useState<string | null>(null);
  const flw = providers.find((p) => p.code === "FLUTTERWAVE");

  const loadOptions = useCallback(() => {
    setOptsError(null);
    api<{ customers: any[] }>("/api/customers?pageSize=100").then((d) =>
      setAccounts(d.customers.map((c) => ({ id: c.accountId, label: `${c.name} (${c.accountNumber})` }))),
    ).catch(() => setOptsError("Couldn't load options"));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadOptions();
  }, [open, loadOptions]);

  const submit = async () => {
    const fingerprint = `${accountId}:${Number(amount)}:${provider}`;
    if (!fundingIntentRef.current || fundingIntentRef.current.fingerprint !== fingerprint) {
      fundingIntentRef.current = readStaffFundingIntent(fingerprint) ?? {
        fingerprint,
        key: crypto.randomUUID(),
      };
      writeStaffFundingIntent(fundingIntentRef.current);
    }
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ payment: { reference: string; status: string; amountNaira: number; checkoutUrl?: string | null; providerMode?: string }; note?: string }>("/api/payments", {
        accountId, amountNaira: Number(amount), provider,
        idempotencyKey: fundingIntentRef.current.key,
      });
      if (res.payment.status === "FAILED" || res.payment.status === "EXPIRED") {
        fundingIntentRef.current = null;
        clearStaffFundingIntent();
        setError("That payment attempt did not complete. Start a new funding request to try again.");
        return;
      }
      if (res.payment.status === "INITIATED" && !res.payment.checkoutUrl) {
        toast.warning(res.note ?? "The provider outcome is still being reconciled. Do not create another payment yet.");
        onDone();
        return;
      }
      fundingIntentRef.current = null;
      clearStaffFundingIntent();
      if (res.payment.checkoutUrl) {
        setCheckoutUrl(res.payment.checkoutUrl);
        toast.success(`Payment ${res.payment.reference} initiated (${naira(res.payment.amountNaira, false)}) — open the provider checkout link to pay`);
      } else {
        toast.success(`Payment ${res.payment.reference} initiated (${naira(res.payment.amountNaira, false)}) — awaiting provider callback`);
        onDone();
      }
    } catch (e) {
      // Keep the key after a timeout/network failure so the next click replays
      // the same immutable intent instead of creating a second payment.
      setError(e instanceof Error ? e.message : "Initiation failed");
    } finally {
      setBusy(false);
    }
  };

  if (checkoutUrl) {
    return (
      <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>Flutterwave checkout ready</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <p className="text-xs text-slate-600">
              The customer completes payment on Flutterwave&apos;s hosted page. Settlement happens only after
              the webhook arrives and passes signature + server-to-server verification.
            </p>
            <div className="rounded-lg border bg-slate-50 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Checkout link</p>
              <p className="mt-1 break-all text-xs text-emerald-800">{checkoutUrl}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { navigator.clipboard?.writeText(checkoutUrl); toast.success("Checkout link copied"); }}>Copy link</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700" onClick={() => window.open(checkoutUrl, "_blank")}>
              <ExternalLink className="h-4 w-4" /> Open checkout
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Initiate provider payment</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="payment-customer">Customer account</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={accountId} onValueChange={setAccountId}>
              <SelectTrigger id="payment-customer"><SelectValue placeholder="Select account" /></SelectTrigger>
              <SelectContent className="max-h-56">
                {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="payment-amount">Amount (₦)</Label>
              <Input id="payment-amount" type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="payment-provider">Provider</Label>
              <Select value={provider} onValueChange={setProvider}>
                <SelectTrigger id="payment-provider"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="FLUTTERWAVE" disabled={flw ? !flw.configured : false}>
                    Flutterwave{flw && !flw.configured ? " — no key" : ""}
                  </SelectItem>
                  <SelectItem value="BANK_TRANSFER">Bank transfer</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            The payment stays PENDING until a verified callback arrives. Wallet funding does NOT auto-activate subscriptions.
          </p>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !accountId || !amount} onClick={submit}>
            {busy ? "Initiating..." : "Initiate"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
