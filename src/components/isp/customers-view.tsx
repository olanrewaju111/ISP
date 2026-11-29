"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { naira, fmtDate, fmtDateTime } from "@/lib/format";
import { StatCard, StatusBadge, Spinner, EmptyState, ErrorNote, SectionTitle } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { UserPlus, RefreshCcw, Plus, Ban, CircleCheck, Search } from "lucide-react";

type CustomerRow = {
  id: string; code: string; name: string; type: string; email?: string; phone?: string;
  area?: string; status: string; verifiedPhone: boolean; verifiedEmail: boolean;
  createdAt: string; accountNumber?: string; accountId?: string;
  services: number; subscriptions: number; walletBalanceNaira: number;
};
type ListData = { total: number; page: number; pageSize: number; customers: CustomerRow[] };

type Detail = {
  customer: CustomerRow & { address?: string; notes?: string; account: any };
  openDuplicates?: { id: string; matchRule: string; primary: { code: string; name: string }; duplicate: { code: string; name: string } }[];
};

export function CustomersView({ me }: ViewProps) {
  const [data, setData] = useState<ListData | null>(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("ALL");
  const [type, setType] = useState("ALL");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState(false);
  // Sweep round 3: duplicate resolution is IRREVERSIBLE (ALREADY_RESOLVED is
  // final on the server) — it now goes through the shared confirm dialog like
  // every other destructive action instead of firing on a misclick.
  const [dupResolve, setDupResolve] = useState<{ id: string; resolution: "CONFIRMED_DUPLICATE" | "DISMISSED"; label: string; detailId: string } | null>(null);
  const [dupBusy, setDupBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [svcOpen, setSvcOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusChange, setStatusChange] = useState<{ id: string; name: string; to: "SUSPENDED" | "ACTIVE" } | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("customers.write");
  const canSvc = canWrite || me.permissions.includes("services.write");

  const load = useCallback(async (opts?: { q?: string; status?: string; type?: string; page?: number }) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(opts?.page ?? page), pageSize: "20" });
      if (opts?.q ?? q) params.set("q", opts?.q ?? q);
      if ((opts?.status ?? status) !== "ALL") params.set("status", opts?.status ?? status);
      if ((opts?.type ?? type) !== "ALL") params.set("type", opts?.type ?? type);
      setData(await api<ListData>(`/api/customers?${params}`));
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load customers");
      toast.error(e instanceof Error ? e.message : "Failed to load customers");
    } finally {
      setLoading(false);
    }
  }, [page, q, status, type]);

  useEffect(() => {
    load();
  }, [load]);

  // global search handoff from topbar
  useEffect(() => {
    const handler = (e: Event) => {
      const term = (e as CustomEvent).detail as string;
      setQ(term);
      setPage(1);
      load({ q: term, page: 1 });
    };
    window.addEventListener("hfx-search", handler);
    return () => window.removeEventListener("hfx-search", handler);
  }, [load]);

  const openDetail = async (id: string) => {
    // Keep the id anchor so a failed fetch can retry in place — the sheet stays open.
    setDetailId(id);
    setDetailLoading(true);
    setDetailError(false);
    try {
      setDetail(await api<Detail>(`/api/customers/${id}`));
      setDetailError(false);
    } catch (e) {
      setDetailError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load customer");
    } finally {
      setDetailLoading(false);
    }
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  const runStatusChange = async () => {
    if (!statusChange) return;
    setStatusBusy(true);
    try {
      await patch(`/api/customers/${statusChange.id}`, { status: statusChange.to });
      toast.success(statusChange.to === "SUSPENDED" ? "Customer suspended" : "Customer reactivated");
      setStatusChange(null);
      openDetail(statusChange.id);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    } finally {
      setStatusBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, phone, code, area..."
            className="pl-8"
            onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); load({ q, page: 1 }); } }} />
        </div>
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); load({ status: v, page: 1 }); }}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All statuses</SelectItem>
            <SelectItem value="ACTIVE">Active</SelectItem>
            <SelectItem value="SUSPENDED">Suspended</SelectItem>
            <SelectItem value="DEACTIVATED">Deactivated</SelectItem>
          </SelectContent>
        </Select>
        <Select value={type} onValueChange={(v) => { setType(v); setPage(1); load({ type: v, page: 1 }); }}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All types</SelectItem>
            <SelectItem value="RESIDENTIAL">Residential</SelectItem>
            <SelectItem value="SME">SME</SelectItem>
            <SelectItem value="ENTERPRISE">Enterprise</SelectItem>
            <SelectItem value="COMMUNITY">Community</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" onClick={() => load()} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="ml-auto text-xs text-muted-foreground">{data?.total ?? 0} customers</span>
        {canWrite ? (
          <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <UserPlus className="h-4 w-4" /> New customer
          </Button>
        ) : null}
      </div>

      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Customer</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Area</TableHead>
              <TableHead className="text-center">Services</TableHead>
              <TableHead className="text-center">Subs</TableHead>
              <TableHead className="text-right">Wallet</TableHead>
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
            ) : data?.customers.length === 0 ? (
              <TableRow><TableCell colSpan={7}><EmptyState title="No customers match" hint="Adjust search or filters" /></TableCell></TableRow>
            ) : data?.customers.map((c) => (
              <TableRow key={c.id} className="cursor-pointer hover:bg-slate-50"
                tabIndex={0}
                aria-label={`Open customer ${c.name}`}
                onClick={() => openDetail(c.id)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(c.id); } }}>
                <TableCell>
                  <p className="font-medium text-slate-800">{c.name}</p>
                  <p className="text-xs text-muted-foreground">{c.code} · {c.phone ?? "no phone"}{c.verifiedPhone ? " ✓" : ""}</p>
                </TableCell>
                <TableCell><Badge variant="outline" className="bg-slate-50">{c.type}</Badge></TableCell>
                <TableCell className="text-sm">{c.area ?? "—"}</TableCell>
                <TableCell className="text-center text-sm tabular-nums">{c.services}</TableCell>
                <TableCell className="text-center text-sm tabular-nums">{c.subscriptions}</TableCell>
                <TableCell className="text-right text-sm tabular-nums font-medium">{naira(c.walletBalanceNaira, false)}</TableCell>
                <TableCell><StatusBadge status={c.status} /></TableCell>
              </TableRow>
            ))}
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

      <CreateCustomerDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(id) => { load(); setCreateOpen(false); if (id) openDetail(id); }}
      />
      <ServiceCreateDialog
        open={svcOpen}
        onClose={() => setSvcOpen(false)}
        onCreated={() => { load(); setSvcOpen(false); }}
      />

      {/* Detail sheet */}
      <Sheet open={!!detail || detailLoading || detailError} onOpenChange={(v) => { if (!v) { setDetail(null); setDetailError(false); setDetailId(null); } }}>
        <SheetContent className="w-full overflow-y-auto p-0 sm:max-w-2xl">
          {detailError ? (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="text-base">Customer detail</SheetTitle>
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
                <SheetTitle className="text-base">Loading customer...</SheetTitle>
              </SheetHeader>
              <div className="px-5 py-4"><Spinner /></div>
            </>
          ) : (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="flex items-center justify-between gap-2 text-base">
                  <span>{detail.customer.name}</span>
                  <StatusBadge status={detail.customer.status} />
                </SheetTitle>
                <p className="text-xs text-muted-foreground">
                  {detail.customer.code} · {detail.customer.account?.accountNumber} · {detail.customer.type} · {detail.customer.area ?? "—"} · {detail.customer.phone}
                </p>
              </SheetHeader>
              <div className="px-5 py-4">
                {detail.openDuplicates && detail.openDuplicates.length > 0 ? (
                  <div className="mb-4 space-y-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    {detail.openDuplicates.map((d) => (
                      <div key={d.id} className="flex items-center justify-between gap-2">
                        <span><b>Possible duplicate:</b> {d.matchRule} with {d.duplicate.code} {d.duplicate.name}</span>
                        {canWrite ? (
                          <span className="flex shrink-0 gap-1.5">
                            <Button size="sm" variant="outline" className="h-6 border-amber-300 text-[11px] text-amber-800 hover:bg-amber-100"
                              title="Confirm: suspend the duplicate identity so the twin cannot transact"
                              onClick={() => setDupResolve({ id: d.id, resolution: "CONFIRMED_DUPLICATE", label: `confirm ${d.duplicate.code} as a true duplicate of ${d.primary.code}`, detailId: detail.customer.id })}>
                              Confirm duplicate
                            </Button>
                            <Button size="sm" variant="outline" className="h-6 border-slate-300 text-[11px] text-slate-600 hover:bg-white"
                              title="Dismiss: a legitimate coincidence"
                              onClick={() => setDupResolve({ id: d.id, resolution: "DISMISSED", label: `dismiss the ${d.matchRule} warning for ${d.duplicate.code}`, detailId: detail.customer.id })}>
                              Dismiss
                            </Button>
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <Tabs defaultValue="overview">
                  <TabsList>
                    <TabsTrigger value="overview">Overview</TabsTrigger>
                    <TabsTrigger value="services">Services ({detail.customer.account?.services?.length ?? 0})</TabsTrigger>
                    <TabsTrigger value="subs">Subscriptions</TabsTrigger>
                    <TabsTrigger value="wallet">Wallet</TabsTrigger>
                    <TabsTrigger value="tickets">Tickets</TabsTrigger>
                  </TabsList>

                  <TabsContent value="overview" className="mt-3 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <StatCard label="Wallet balance" value={naira(detail.customer.account?.wallet?.balance ?? 0)} />
                      <StatCard label="Lifetime funded" value={naira(detail.customer.account?.wallet?.totalFunded ?? 0)} />
                    </div>
                    <div className="rounded-lg border p-3 text-xs text-slate-600">
                      <p><b>Email:</b> {detail.customer.email ?? "—"} {detail.customer.verifiedEmail ? "(verified)" : ""}</p>
                      <p className="mt-1"><b>Address:</b> {detail.customer.address ?? "—"}</p>
                      <p className="mt-1"><b>Joined:</b> {fmtDate(detail.customer.createdAt)}</p>
                      <p className="mt-1"><b>Billing mode:</b> {detail.customer.account?.billingMode}</p>
                    </div>
                    {canWrite ? (
                      <div className="flex gap-2">
                        {detail.customer.status === "ACTIVE" ? (
                          <Button size="sm" variant="outline" className="border-red-200 text-red-600 hover:bg-red-50"
                            onClick={() => setStatusChange({ id: detail.customer.id, name: detail.customer.name, to: "SUSPENDED" })}>
                            <Ban className="h-4 w-4" /> Suspend
                          </Button>
                        ) : (
                          <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                            onClick={() => setStatusChange({ id: detail.customer.id, name: detail.customer.name, to: "ACTIVE" })}>
                            <CircleCheck className="h-4 w-4" /> Reactivate
                          </Button>
                        )}
                        <Button size="sm" variant="outline" onClick={() => { setSvcOpen(true); setDetail(null); }}>
                          <Plus className="h-4 w-4" /> Add service
                        </Button>
                      </div>
                    ) : null}
                  </TabsContent>

                  <TabsContent value="services" className="mt-3">
                    {(detail.customer.account?.services ?? []).length === 0 ? (
                      <EmptyState title="No services yet" hint="Add a service to start subscriptions" />
                    ) : (
                      <ul className="space-y-2">
                        {detail.customer.account.services.map((s: any) => (
                          <li key={s.id} className="rounded-lg border p-3">
                            <div className="flex items-center justify-between">
                              <p className="text-sm font-medium text-slate-800">{s.name}</p>
                              <StatusBadge status={s.status} />
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {s.code} · {s.type} · identity <code className="rounded bg-slate-100 px-1">{s.networkIdentity}</code>
                            </p>
                            <p className="text-xs text-muted-foreground">{s.locationText}{s.nasDevice ? ` · NAS ${s.nasDevice.code} (${s.nasDevice.site})` : ""}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </TabsContent>

                  <TabsContent value="subs" className="mt-3">
                    {(detail.customer.account?.subscriptions ?? []).length === 0 ? (
                      <EmptyState title="No subscriptions yet" />
                    ) : (
                      <ul className="space-y-2">
                        {detail.customer.account.subscriptions.map((s: any) => (
                          <li key={s.id} className="rounded-lg border p-3">
                            <div className="flex items-center justify-between">
                              <p className="text-sm font-medium text-slate-800">{s.product.name}</p>
                              <StatusBadge status={s.status} />
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {s.reference} · {s.service.name} · {naira(s.priceAtPurchase)} · {s.autoRenew ? "auto-renew on" : "auto-renew off"}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              Activated {fmtDate(s.activationTime)} · Expires {fmtDate(s.expiryTime)}
                              {s.voucher ? ` · voucher ${s.voucher.code}` : ""}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </TabsContent>

                  <TabsContent value="wallet" className="mt-3">
                    <SectionTitle>Ledger</SectionTitle>
                    {(detail.customer.account?.wallet?.ledger ?? []).length === 0 ? (
                      <EmptyState title="No wallet activity" />
                    ) : (
                      <ul className="mt-2 divide-y rounded-lg border">
                        {detail.customer.account.wallet.ledger.map((l: any) => (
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
                    )}
                  </TabsContent>

                  <TabsContent value="tickets" className="mt-3">
                    {(detail.customer.account?.tickets ?? []).length === 0 ? (
                      <EmptyState title="No tickets" />
                    ) : (
                      <ul className="space-y-2">
                        {detail.customer.account.tickets.map((t: any) => (
                          <li key={t.id} className="flex items-center justify-between rounded-lg border p-3">
                            <div>
                              <p className="text-sm text-slate-800">{t.subject}</p>
                              <p className="text-xs text-muted-foreground">{t.reference} · {t.category}</p>
                            </div>
                            <div className="flex gap-1.5">
                              <StatusBadge status={t.priority} />
                              <StatusBadge status={t.status} />
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </TabsContent>
                </Tabs>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <ConfirmActionDialog
        open={!!statusChange}
        onOpenChange={(v) => { if (!v) setStatusChange(null); }}
        title={statusChange?.to === "SUSPENDED" ? `Suspend ${statusChange?.name}?` : `Reactivate ${statusChange?.name}?`}
        body={statusChange?.to === "SUSPENDED"
          ? "Suspends the customer's internet access and blocks new sales until reactivated"
          : "Restores the customer's internet access and re-enables sales on this account"}
        confirmLabel={statusChange?.to === "SUSPENDED" ? "Suspend customer" : "Reactivate customer"}
        destructive={statusChange?.to === "SUSPENDED"}
        busy={statusBusy}
        onConfirm={runStatusChange}
      />

      {/* Duplicate resolution — irreversible (ALREADY_RESOLVED is final server-side). */}
      <ConfirmActionDialog
        open={!!dupResolve}
        onOpenChange={(v) => { if (!v) setDupResolve(null); }}
        title={dupResolve?.resolution === "CONFIRMED_DUPLICATE" ? "Confirm duplicate?" : "Dismiss duplicate warning?"}
        body={dupResolve?.resolution === "CONFIRMED_DUPLICATE"
          ? `This will ${dupResolve?.label ?? ""}. The duplicate identity is suspended permanently — the resolution cannot be reopened.`
          : `This will ${dupResolve?.label ?? ""}. The warning is closed permanently — it cannot be reopened.`}
        confirmLabel={dupResolve?.resolution === "CONFIRMED_DUPLICATE" ? "Confirm duplicate" : "Dismiss warning"}
        destructive={dupResolve?.resolution === "CONFIRMED_DUPLICATE"}
        busy={dupBusy}
        onConfirm={async () => {
          if (!dupResolve) return;
          setDupBusy(true);
          try {
            await patch("/api/customers/duplicates", { duplicateId: dupResolve.id, resolution: dupResolve.resolution });
            toast.success(dupResolve.resolution === "CONFIRMED_DUPLICATE"
              ? "Duplicate confirmed — duplicate record suspended (audited)"
              : "Duplicate warning dismissed (audited)");
            openDetail(dupResolve.detailId);
            setDupResolve(null);
          } catch (e) {
            toast.error(e instanceof Error ? e.message : "Failed");
          } finally {
            setDupBusy(false);
          }
        }}
      />
    </div>
  );
}

function CreateCustomerDialog({ open, onClose, onCreated }: {
  open: boolean; onClose: () => void; onCreated: (id?: string) => void;
}) {
  const [form, setForm] = useState({ name: "", type: "RESIDENTIAL", email: "", phone: "", address: "", area: "", notes: "" });
  const [busy, setBusy] = useState(false);
  const [dupWarning, setDupWarning] = useState<{ id: string; name: string; rule: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async (confirmDuplicate?: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ customer: { id: string; code?: string } | null; duplicateWarning: { id: string; name: string; rule: string }[] | null }>(
        "/api/customers",
        { ...form, confirmDuplicate },
      );
      if (res.duplicateWarning) {
        setDupWarning(res.duplicateWarning);
      } else {
        toast.success(`Customer ${res.customer?.code} created with wallet`);
        setForm({ name: "", type: "RESIDENTIAL", email: "", phone: "", address: "", area: "", notes: "" });
        setDupWarning(null);
        onCreated(res.customer?.id);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) { setDupWarning(null); onClose(); } }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New customer</DialogTitle>
        </DialogHeader>
        {dupWarning ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <b>Duplicate warning:</b> similar customers found — {dupWarning.map((d) => `${d.name} (${d.rule})`).join(", ")}. Create anyway?
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Name / business</Label>
            <Input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Adeola Adeyemi" />
          </div>
          <div className="space-y-1.5">
            <Label>Type</Label>
            <Select value={form.type} onValueChange={(v) => set("type", v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="RESIDENTIAL">Residential</SelectItem>
                <SelectItem value="SME">SME</SelectItem>
                <SelectItem value="ENTERPRISE">Enterprise</SelectItem>
                <SelectItem value="COMMUNITY">Community</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Phone</Label>
            <Input value={form.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+234..." />
          </div>
          <div className="space-y-1.5">
            <Label>Email</Label>
            <Input value={form.email} onChange={(e) => set("email", e.target.value)} type="email" />
          </div>
          <div className="space-y-1.5">
            <Label>Area</Label>
            <Input value={form.area} onChange={(e) => set("area", e.target.value)} placeholder="e.g. Lekki Phase 1" />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Address</Label>
            <Input value={form.address} onChange={(e) => set("address", e.target.value)} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Notes</Label>
            <Textarea value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={2} />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          {dupWarning ? (
            <Button className="bg-amber-600 hover:bg-amber-700" disabled={busy} onClick={() => submit(true)}>
              Create anyway
            </Button>
          ) : (
            <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.name} onClick={() => submit()}>
              {busy ? "Creating..." : "Create customer"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ServiceCreateDialog({ open, onClose, onCreated, accountId }: {
  open: boolean; onClose: () => void; onCreated: () => void; accountId?: string;
}) {
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [form, setForm] = useState({ accountId: accountId ?? "", name: "", type: "PPPOE", networkIdentity: "", locationText: "", nasDeviceId: "", status: "PENDING_INSTALL" });
  const [devices, setDevices] = useState<{ id: string; code: string; site: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [accountsError, setAccountsError] = useState(false);
  const [devicesError, setDevicesError] = useState(false);

  const loadOptions = useCallback(() => {
    setAccountsError(false);
    setDevicesError(false);
    api<{ customers: CustomerRow[] }>("/api/customers?pageSize=100").then((d) =>
      setAccounts(d.customers.filter((c) => c.accountId).map((c) => ({ id: c.accountId!, label: `${c.name} (${c.accountNumber})` }))),
    ).catch(() => setAccountsError(true));
    api<{ devices: { id: string; code: string; site: string }[] }>("/api/network").then((d) => setDevices(d.devices)).catch(() => setDevicesError(true));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadOptions();
  }, [open, loadOptions]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await post("/api/services", { ...form, nasDeviceId: form.nasDeviceId || undefined });
      toast.success("Service created");
      onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader><DialogTitle>New service</DialogTitle></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Customer account</Label>
            {accountsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={form.accountId} onValueChange={(v) => setForm((f) => ({ ...f, accountId: v }))}>
              <SelectTrigger><SelectValue placeholder="Select account" /></SelectTrigger>
              <SelectContent>
                {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Service name</Label>
            <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="Home Fibre — Site" />
          </div>
          <div className="space-y-1.5">
            <Label>Type</Label>
            <Select value={form.type} onValueChange={(v) => setForm((f) => ({ ...f, type: v }))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="PPPOE">PPPoE</SelectItem>
                <SelectItem value="STARLINK_KIT">Starlink kit</SelectItem>
                <SelectItem value="HOTSPOT">Hotspot</SelectItem>
                <SelectItem value="DEDICATED">Dedicated</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Network identity</Label>
            <Input value={form.networkIdentity} onChange={(e) => setForm((f) => ({ ...f, networkIdentity: e.target.value }))} placeholder="PPPoE username or MAC" />
          </div>
          <div className="space-y-1.5">
            <Label>NAS device</Label>
            {devicesError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={form.nasDeviceId} onValueChange={(v) => setForm((f) => ({ ...f, nasDeviceId: v }))}>
              <SelectTrigger><SelectValue placeholder="Select NAS" /></SelectTrigger>
              <SelectContent>
                {devices.map((d) => <SelectItem key={d.id} value={d.id}>{d.code} — {d.site}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Location</Label>
            <Input value={form.locationText} onChange={(e) => setForm((f) => ({ ...f, locationText: e.target.value }))} />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.accountId || !form.name || !form.networkIdentity} onClick={submit}>
            {busy ? "Creating..." : "Create service"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
