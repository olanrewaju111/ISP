"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { naira, fmtDate, fmtDateTime, gb, kbps, daysUntil, maskVoucherCode } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, SectionTitle } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Progress } from "@/components/ui/progress";
import { toast } from "sonner";
import { Plus, RefreshCcw, Search, Zap, Pause, PlayCircle, XCircle, RefreshCcwDot, CalendarClock } from "lucide-react";

type SubRow = {
  id: string; reference: string; status: string; source: string;
  product: string; productCode: string; category: string;
  service: string; networkIdentity: string;
  customer: string; customerCode: string; area?: string;
  purchaseTime: string; activationTime?: string; scheduledActivationTime?: string; expiryTime?: string;
  autoRenew: boolean; priceNaira: number; dataUsedGb: number; dataAllowanceGb: number | null;
  fupState: string; promoDataGb: number; voucherCode?: string; renewalAttempts: number;
};
type ListData = { total: number; page: number; pageSize: number; subscriptions: SubRow[] };

type SubDetail = {
  subscription: {
    id: string; reference: string; status: string; source: string; autoRenew: boolean;
    product: any; service: any; account: any; events: any[]; voucher?: any; promotion?: any;
    fupCounters: any[]; radiusSessions: any[]; entitlements: any[];
    dataUsedMb: number; dataAllowanceMb: number | null; promoDataMb: number; promoDataUsedMb: number;
    rolloverMb: number; rolloverUsedMb: number; rolloverExpiresAt?: string | null;
    downloadUsedMb: number; uploadUsedMb: number; fupState: string; priceAtPurchase: number;
    activationTime?: string; expiryTime?: string; scheduledActivationTime?: string; purchaseTime: string;
    renewalAttempts: number; maxRenewalAttempts: number; lastRenewalAt?: string;
  };
  radiusSessions: any[];
};

export function SubscriptionsView({ me }: ViewProps) {
  const [data, setData] = useState<ListData | null>(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("ALL");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SubDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ id: string; kind: "RENEW" | "SUSPEND" | "CANCEL"; idempotencyKey?: string; expectedExpiryTime?: string | null } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("subscriptions.write");

  const load = useCallback(async (opts?: { page?: number }) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(opts?.page ?? page), pageSize: "20" });
      if (q) params.set("q", q);
      if (status !== "ALL") params.set("status", status);
      setData(await api<ListData>(`/api/subscriptions?${params}`));
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load subscriptions");
      toast.error(e instanceof Error ? e.message : "Failed to load subscriptions");
    } finally {
      setLoading(false);
    }
  }, [page, q, status]);

  useEffect(() => { load(); }, [load]);

  const openDetail = async (id: string) => {
    // Keep the id anchor so a failed fetch can retry in place — the sheet stays open.
    setDetailId(id);
    setDetailLoading(true);
    setDetailError(false);
    try {
      setDetail(await api<SubDetail>(`/api/subscriptions/${id}`));
      setDetailError(false);
    } catch (e) {
      setDetailError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setDetailLoading(false);
    }
  };

  const act = async (id: string, action: string, extra?: Record<string, unknown>, label?: string): Promise<boolean> => {
    try {
      await patch(`/api/subscriptions/${id}`, { action, ...extra });
      toast.success(label ?? `${action.replace(/_/g, " ").toLowerCase()} done`);
      await load();
      if (detail) await openDetail(id);
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
      return false;
    }
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  const runPendingAction = async () => {
    if (!pendingAction) return;
    setActionBusy(true);
    try {
      let succeeded = false;
      if (pendingAction.kind === "RENEW") {
        succeeded = await act(pendingAction.id, "RENEW", { idempotencyKey: pendingAction.idempotencyKey, expectedExpiryTime: pendingAction.expectedExpiryTime }, "Renewed");
      } else if (pendingAction.kind === "SUSPEND") {
        succeeded = await act(pendingAction.id, "SUSPEND", { reason: "Administrative suspension" }, "Suspended");
      } else {
        succeeded = await act(pendingAction.id, "CANCEL", { reason: "Customer request" }, "Cancelled");
      }
      if (succeeded) setPendingAction(null);
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} className="pl-8" placeholder="Reference, customer, product..."
            onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); load({ page: 1 }); } }} />
        </div>
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); load({ page: 1 }); }}>
          <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All statuses</SelectItem>
            <SelectItem value="PENDING_PAYMENT">Pending payment</SelectItem>
            <SelectItem value="SCHEDULED">Scheduled</SelectItem>
            <SelectItem value="ACTIVE">Active</SelectItem>
            <SelectItem value="EXPIRED">Expired</SelectItem>
            <SelectItem value="SUSPENDED">Suspended</SelectItem>
            <SelectItem value="CANCELLED">Cancelled</SelectItem>
            <SelectItem value="FAILED">Failed</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" onClick={() => load()} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="ml-auto text-xs text-muted-foreground">{data?.total ?? 0} subscriptions</span>
        {canWrite ? (
          <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> New subscription
          </Button>
        ) : null}
      </div>

      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Subscription</TableHead>
              <TableHead>Customer</TableHead>
              <TableHead>Product</TableHead>
              <TableHead className="text-right">Price</TableHead>
              <TableHead>Expiry</TableHead>
              <TableHead>Usage</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={7}><Spinner /></TableCell></TableRow>
            ) : loadError ? (
              <TableRow>
                <TableCell colSpan={7}>
                  <div className="flex items-center gap-3">
                    <div className="flex-1"><ErrorNote message={`Couldn't load — ${loadError}`} /></div>
                    <Button size="sm" variant="outline" onClick={() => load()}>Retry</Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : data?.subscriptions.length === 0 ? (
              <TableRow><TableCell colSpan={7}><EmptyState title="No subscriptions match" /></TableCell></TableRow>
            ) : data?.subscriptions.map((s) => {
              const d = daysUntil(s.expiryTime);
              const usagePct = s.dataAllowanceGb ? Math.min(100, Math.round((s.dataUsedGb / s.dataAllowanceGb) * 100)) : null;
              return (
                <TableRow key={s.id} className="cursor-pointer hover:bg-slate-50"
                  tabIndex={0}
                  aria-label={`Open subscription ${s.reference}`}
                  onClick={() => openDetail(s.id)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(s.id); } }}>
                  <TableCell>
                    <p className="font-medium text-slate-800">{s.reference}</p>
                    <p className="text-xs text-muted-foreground">{s.service} · {s.networkIdentity}{s.voucherCode ? ` · ${s.voucherCode}` : ""}</p>
                  </TableCell>
                  <TableCell>
                    <p className="text-sm">{s.customer}</p>
                    <p className="text-xs text-muted-foreground">{s.customerCode} · {s.area ?? "—"}</p>
                  </TableCell>
                  <TableCell>
                    <p className="text-sm">{s.product}</p>
                    <p className="text-xs text-muted-foreground">{s.productCode} · {s.autoRenew ? "auto-renew" : s.source.toLowerCase()}</p>
                  </TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{naira(s.priceNaira, false)}</TableCell>
                  <TableCell>
                    {s.status === "SCHEDULED" && s.scheduledActivationTime ? (
                      <span className="text-xs text-amber-700">activates {fmtDateTime(s.scheduledActivationTime)}</span>
                    ) : s.expiryTime ? (
                      <span className={`text-xs ${d !== null && d <= 3 ? "font-medium text-red-600" : "text-muted-foreground"}`}>{fmtDate(s.expiryTime)}{d !== null && d >= 0 ? ` (${d}d)` : ""}</span>
                    ) : "—"}
                  </TableCell>
                  <TableCell className="w-28">
                    {usagePct !== null ? (
                      <div>
                        <p className="text-xs tabular-nums">{s.dataUsedGb} / {s.dataAllowanceGb} GB</p>
                        <Progress value={usagePct} className="mt-1 h-1.5" />
                      </div>
                    ) : (
                      <span className="text-xs tabular-nums">{s.dataUsedGb} GB{s.fupState !== "NOT_APPLICABLE" ? ` · FUP ${s.fupState.toLowerCase()}` : ""}</span>
                    )}
                  </TableCell>
                  <TableCell><StatusBadge status={s.status} /></TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {totalPages > 1 ? (
        <div className="flex items-center justify-center gap-3">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => { setPage(page - 1); load({ page: page - 1 }); }}>Previous</Button>
          <span className="text-xs text-muted-foreground">Page {page} of {totalPages}</span>
          <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => { setPage(page + 1); load({ page: page + 1 }); }}>Next</Button>
        </div>
      ) : null}

      <CreateSubscriptionDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={() => { load(); setCreateOpen(false); }} />

      <Sheet open={!!detail || detailLoading || detailError} onOpenChange={(v) => { if (!v) { setDetail(null); setDetailError(false); setDetailId(null); } }}>
        <SheetContent className="w-full overflow-y-auto p-0 sm:max-w-2xl">
          {detailError ? (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="text-base">Subscription detail</SheetTitle>
              </SheetHeader>
              <div className="space-y-3 px-5 py-4">
                <ErrorNote message="Couldn't load the details — check your connection and try again." />
                <Button variant="outline" disabled={detailLoading} onClick={() => detailId && openDetail(detailId)}>
                  {detailLoading ? "Retrying..." : "Retry"}
                </Button>
              </div>
            </>
          ) : detailLoading || !detail ? (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="text-base">Loading subscription...</SheetTitle>
              </SheetHeader>
              <div className="px-5 py-4"><Spinner /></div>
            </>
          ) : (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="flex items-center justify-between gap-2 text-base">
                  <span>{detail.subscription.reference}</span>
                  <StatusBadge status={detail.subscription.status} />
                </SheetTitle>
                <p className="text-xs text-muted-foreground">
                  {detail.subscription.account?.customer?.name} · {detail.subscription.product.name} · {detail.subscription.service.name} ({detail.subscription.service.networkIdentity})
                </p>
              </SheetHeader>
              <div className="space-y-4 px-5 py-4">
                {/* Key facts */}
                <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                  <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Price (snapshot)</p><p className="mt-0.5 font-semibold">{naira(detail.subscription.priceAtPurchase)}</p></div>
                  <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Activated</p><p className="mt-0.5 font-semibold">{fmtDate(detail.subscription.activationTime)}</p></div>
                  <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Expiry</p><p className="mt-0.5 font-semibold">{fmtDate(detail.subscription.expiryTime)}</p></div>
                  <div className="rounded-lg border p-2.5"><p className="text-muted-foreground">Auto-renew</p><p className="mt-0.5 font-semibold">{detail.subscription.autoRenew ? "On" : "Off"}</p></div>
                </div>

                {/* Usage */}
                <div className="rounded-lg border p-3">
                  <SectionTitle>Usage (separate paid vs promo)</SectionTitle>
                  <div className="mt-2 space-y-1.5 text-xs">
                    <div className="flex justify-between"><span className="text-muted-foreground">Paid allowance</span><span className="tabular-nums">{detail.subscription.dataAllowanceMb ? gb(detail.subscription.dataUsedMb) + " / " + gb(detail.subscription.dataAllowanceMb) : gb(detail.subscription.dataUsedMb) + " (unlimited)"}</span></div>
                    {detail.subscription.dataAllowanceMb ? (
                      <div className="flex justify-between"><span className="text-muted-foreground">Rollover pool (banked unused)</span><span className="tabular-nums">{gb(Math.max(0, detail.subscription.rolloverMb - detail.subscription.rolloverUsedMb))} available{detail.subscription.rolloverExpiresAt ? <span className="text-muted-foreground"> · grace until {fmtDate(detail.subscription.rolloverExpiresAt)}</span> : null}</span></div>
                    ) : null}
                    <div className="flex justify-between"><span className="text-muted-foreground">Download / upload</span><span className="tabular-nums">{gb(detail.subscription.downloadUsedMb)} / {gb(detail.subscription.uploadUsedMb)}</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">Promotional (separate)</span><span className="tabular-nums">{gb(detail.subscription.promoDataUsedMb)} of {detail.subscription.promoDataMb ? gb(detail.subscription.promoDataMb) : "0"}</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">FUP state</span><StatusBadge status={detail.subscription.fupState} /></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">Speed profile</span><span>{kbps(detail.subscription.product.downloadKbps)} ↓ / {kbps(detail.subscription.product.uploadKbps)} ↑</span></div>
                  </div>
                </div>

                {/* FUP counters */}
                {detail.subscription.fupCounters?.length ? (
                  <div className="rounded-lg border p-3">
                    <SectionTitle>FUP counters (SRS 6.4)</SectionTitle>
                    <ul className="mt-2 space-y-2 text-xs">
                      {detail.subscription.fupCounters.map((c: any) => {
                      const threshold = c.policy?.thresholdMb ?? 0;
                      const pct = threshold ? Math.min(100, Math.round((c.usedMb / threshold) * 100)) : 0;
                      return (
                        <li key={c.id}>
                          <div className="flex justify-between"><span>{c.policy?.code ?? "FUP"} · {c.periodKey}</span><span className="tabular-nums">{pct}%</span></div>
                            <Progress value={pct} className="mt-1 h-1.5" />
                            <p className="mt-0.5 text-[10px] text-muted-foreground">notified: {JSON.parse(c.notifiedLevels || "[]").join(", ") || "none"}% · state {c.state}</p>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {/* Actions */}
                {canWrite ? (
                  <div className="rounded-lg border p-3">
                    <SectionTitle>Lifecycle actions</SectionTitle>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {["PENDING_PAYMENT", "SCHEDULED", "DRAFT"].includes(detail.subscription.status) ? (
                        <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => act(detail.subscription.id, "ACTIVATE_NOW", {}, "Activated now")}>
                          <Zap className="h-4 w-4" /> Activate now
                        </Button>
                      ) : null}
                      {["ACTIVE", "EXPIRED"].includes(detail.subscription.status) ? (
                        <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => {
                          const cycle = (detail.subscription.expiryTime ?? detail.subscription.purchaseTime).replace(/\D/g, "") || "initial";
                          setPendingAction({
                            id: detail.subscription.id,
                            kind: "RENEW",
                            idempotencyKey: `renew-${detail.subscription.id}-${cycle}`,
                            expectedExpiryTime: detail.subscription.expiryTime ?? null,
                          });
                        }}>
                          <RefreshCcwDot className="h-4 w-4" /> Renew
                        </Button>
                      ) : null}
                      {detail.subscription.status === "ACTIVE" ? (
                        <Button size="sm" variant="outline" className="border-red-200 text-red-600 hover:bg-red-50" onClick={() => setPendingAction({ id: detail.subscription.id, kind: "SUSPEND" })}>
                          <Pause className="h-4 w-4" /> Suspend
                        </Button>
                      ) : null}
                      {detail.subscription.status === "SUSPENDED" ? (
                        <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => act(detail.subscription.id, "REACTIVATE", {}, "Reactivated")}>
                          <PlayCircle className="h-4 w-4" /> Reactivate
                        </Button>
                      ) : null}
                      {["ACTIVE", "PENDING_PAYMENT", "SCHEDULED"].includes(detail.subscription.status) ? (
                        <Button size="sm" variant="outline" className="border-slate-200 text-slate-600" onClick={() => setPendingAction({ id: detail.subscription.id, kind: "CANCEL" })}>
                          <XCircle className="h-4 w-4" /> Cancel
                        </Button>
                      ) : null}
                      <div className="flex items-center gap-2 rounded-lg border px-3 py-1.5">
                        <CalendarClock className="h-4 w-4 text-slate-400" />
                        <span className="text-xs text-muted-foreground">Auto-renew</span>
                        <Switch
                          checked={detail.subscription.autoRenew}
                          onCheckedChange={() => act(detail.subscription.id, "TOGGLE_AUTO_RENEW", {}, "Auto-renew toggled")}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* Live sessions */}
                {detail.radiusSessions?.length ? (
                  <div className="rounded-lg border p-3">
                    <SectionTitle>RADIUS sessions</SectionTitle>
                    <ul className="mt-2 space-y-1.5 text-xs">
                      {detail.radiusSessions.map((s: any) => (
                        <li key={s.id} className="flex items-center justify-between rounded border px-2.5 py-1.5">
                          <span><code className="rounded bg-slate-100 px-1">{s.sessionKey}</code> · {s.username} · {s.framedIp}</span>
                          <span className="text-muted-foreground">{gb(s.inputOctetsMb + s.outputOctetsMb)} · {s.status}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {/* Lifecycle history */}
                <div className="rounded-lg border p-3">
                  <SectionTitle>Lifecycle history</SectionTitle>
                  <ol className="mt-2 space-y-0">
                    {detail.subscription.events.map((ev: any, idx: number) => (
                      <li key={ev.id} className="relative flex gap-3 pb-3 pl-1 last:pb-0">
                        <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${idx === 0 ? "bg-emerald-500" : "bg-slate-300"}`} />
                        {idx < detail.subscription.events.length - 1 ? (
                          <span className="absolute left-[4.5px] top-3.5 h-full w-px bg-slate-200" />
                        ) : null}
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-slate-700">{ev.event.replace(/_/g, " ")} <span className="font-normal text-muted-foreground">· {ev.actor}</span></p>
                          {ev.note ? <p className="text-[11px] text-muted-foreground">{ev.note}</p> : null}
                          <p className="text-[10px] text-muted-foreground">{fmtDateTime(ev.createdAt)}</p>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>

                {detail.subscription.voucher ? (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                    Redeemed from voucher <code className="rounded bg-white px-1">{maskVoucherCode(detail.subscription.voucher.code)}</code> · wholesale {naira(detail.subscription.voucher.wholesaleCost)}
                  </div>
                ) : null}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      {/* Lifecycle confirmations — renew charges money, cancel is irreversible */}
      <ConfirmActionDialog
        open={!!pendingAction}
        onOpenChange={(v) => { if (!v) setPendingAction(null); }}
        title={pendingAction ? (pendingAction.kind === "RENEW" ? "Renew subscription" : pendingAction.kind === "SUSPEND" ? "Suspend subscription" : "Cancel subscription") : ""}
        body={pendingAction
          ? pendingAction.kind === "RENEW"
            ? detail && detail.subscription.id === pendingAction.id
              ? `Charges the wallet ${naira(detail.subscription.priceAtPurchase)} and extends the plan by one cycle`
              : "Charges the wallet and extends the plan by one cycle"
            : pendingAction.kind === "SUSPEND"
              ? "Suspends the customer's internet access and blocks new sales until reactivated"
              : "Cancels this subscription permanently — it cannot be reactivated"
          : ""}
        confirmLabel={pendingAction?.kind === "RENEW" ? "Renew now" : pendingAction?.kind === "SUSPEND" ? "Suspend" : "Cancel subscription"}
        destructive={pendingAction?.kind === "CANCEL"}
        busy={actionBusy}
        onConfirm={runPendingAction}
      />
    </div>
  );
}

function CreateSubscriptionDialog({ open, onClose, onCreated }: {
  open: boolean; onClose: () => void; onCreated: () => void;
}) {
  const [services, setServices] = useState<{ id: string; label: string; accountName: string }[]>([]);
  const [products, setProducts] = useState<{ id: string; label: string; retail: number; category: string }[]>([]);
  const [form, setForm] = useState({ serviceId: "", productId: "", activationMode: "NOW", scheduledAt: "", autoRenew: false, source: "WALLET" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [servicesError, setServicesError] = useState(false);
  const [productsError, setProductsError] = useState(false);

  const loadOptions = useCallback(() => {
    setServicesError(false);
    setProductsError(false);
    api<{ services: any[] }>("/api/services").then((d) =>
      setServices(d.services.map((s) => ({ id: s.id, label: `${s.customer} — ${s.name} (${s.code})`, accountName: s.customer }))),
    ).catch(() => setServicesError(true));
    api<{ products: any[] }>("/api/products?status=ACTIVE").then((d) =>
      setProducts(d.products.map((p) => ({ id: p.id, label: `${p.name} — ${naira(p.retailNaira, false)}`, retail: p.retailNaira, category: p.category }))),
    ).catch(() => setProductsError(true));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadOptions();
  }, [open, loadOptions]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ reference: string; status: string }>("/api/subscriptions", {
        serviceId: form.serviceId,
        productId: form.productId,
        activationMode: form.activationMode,
        scheduledActivationTime: form.scheduledAt ? new Date(form.scheduledAt).toISOString() : undefined,
        autoRenew: form.autoRenew,
        source: form.source,
      });
      toast.success(`Subscription ${res.reference} ${res.status === "ACTIVE" ? "activated" : res.status.toLowerCase().replace(/_/g, " ")}`);
      onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Purchase failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader><DialogTitle>New subscription</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Service (customer + installation)</Label>
            {servicesError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={form.serviceId} onValueChange={(v) => setForm((f) => ({ ...f, serviceId: v }))}>
              <SelectTrigger><SelectValue placeholder="Select service" /></SelectTrigger>
              <SelectContent className="max-h-64">
                {services.map((s) => <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Product (eligibility validated)</Label>
            {productsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={form.productId} onValueChange={(v) => setForm((f) => ({ ...f, productId: v }))}>
              <SelectTrigger><SelectValue placeholder="Select product" /></SelectTrigger>
              <SelectContent className="max-h-64">
                {products.map((p) => <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Activation</Label>
              <Select value={form.activationMode} onValueChange={(v) => setForm((f) => ({ ...f, activationMode: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="NOW">Immediate</SelectItem>
                  <SelectItem value="SCHEDULED">Scheduled</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Payment source</Label>
              <Select value={form.source} onValueChange={(v) => setForm((f) => ({ ...f, source: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="WALLET">Wallet debit</SelectItem>
                  <SelectItem value="PAYMENT">Pending payment</SelectItem>
                  <SelectItem value="ADMIN_GRANT">Admin grant</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          {form.activationMode === "SCHEDULED" ? (
            <div className="space-y-1.5">
              <Label>Scheduled activation time</Label>
              <Input type="datetime-local" value={form.scheduledAt} onChange={(e) => setForm((f) => ({ ...f, scheduledAt: e.target.value }))} />
            </div>
          ) : null}
          <div className="flex items-center justify-between rounded-lg border px-3 py-2">
            <div>
              <p className="text-sm">Auto-renewal</p>
              <p className="text-xs text-muted-foreground">Full wallet debit or nothing at expiry</p>
            </div>
            <Switch checked={form.autoRenew} onCheckedChange={(v) => setForm((f) => ({ ...f, autoRenew: v }))} />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.serviceId || !form.productId} onClick={submit}>
            {busy ? "Processing..." : "Purchase"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
