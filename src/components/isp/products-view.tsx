"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { naira, kbps, fmtDate } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import { Plus, RefreshCcw, Package, Infinity as InfinityIcon, Pencil, Trash2, Power } from "lucide-react";
import { SOCIAL_APPS, SOCIAL_APP_KEYS } from "@/lib/social-bundles";

type Product = {
  id: string; code: string; name: string; category: string; description?: string;
  retailNaira: number; wholesaleNaira: number | null;
  minRetailNaira: number | null; maxRetailNaira: number | null;
  validityDays: number | null; validityHours: number | null;
  billingCycle: string | null; rolloverEnabled: boolean; rolloverMaxGb: number | null;
  downloadKbps: number | null; uploadKbps: number | null; allowanceGb: number | null;
  fup: { code: string; name: string; thresholdMb: number; postSpeedKbps: number | null } | null;
  serviceCategories: string[]; allowedLocations: string[]; appScope: string[]; status: string; version: number;
  terms?: string; effectiveFrom: string; effectiveTo?: string; activeSubs: number; vouchersIssued: number;
};

type FupOption = { id: string; code: string; name: string };

const EMPTY_FORM = {
  code: "", name: "", category: "FIXED_DATA", retailNaira: "", wholesaleNaira: "",
  minRetailNaira: "", maxRetailNaira: "",
  validityDays: "30", validityHours: "", downloadKbps: "", uploadKbps: "", allowanceGb: "",
  billingCycle: "", rolloverEnabled: false, rolloverMaxGb: "",
  fupPolicyId: "", terms: "", serviceCategories: [] as string[], appScope: [] as string[], description: "",
};

export function ProductsView({ me }: ViewProps) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [fups, setFups] = useState<FupOption[]>([]);
  const [fupError, setFupError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [deleting, setDeleting] = useState<Product | null>(null);
  const [loading, setLoading] = useState(true);
  // Demo hygiene: retired plans stay in the catalogue for history integrity, so
  // the shelf defaults to the sellable set; All/Retired are one click away.
  const [statusFilter, setStatusFilter] = useState<"ACTIVE" | "INACTIVE" | "ALL">("ACTIVE");

  const canWrite = me.permissions.includes("*") || me.permissions.includes("products.write");

  const load = useCallback(async () => {
    setLoading(true);
    // Products and the FUP catalogue load independently — a failure on one must never
    // blank out the other (marketing managers can read products but not FUP admin data).
    const [pRes, fRes] = await Promise.allSettled([
      api<{ products: Product[] }>("/api/products"),
      api<{ policies: FupOption[] }>("/api/fup/policies"),
    ]);
    if (pRes.status === "fulfilled") {
      setProducts(pRes.value.products);
    } else {
      setProducts(null);
      toast.error(pRes.reason instanceof Error ? pRes.reason.message : "Failed to load plans");
    }
    if (fRes.status === "fulfilled") {
      setFups(fRes.value.policies.map((x) => ({ id: x.id, code: x.code, name: x.name })));
      setFupError(null);
    } else {
      setFupError(fRes.reason instanceof Error ? fRes.reason.message : "Failed to load FUP policies");
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const toggleStatus = async (p: Product) => {
    try {
      await patch("/api/products", { id: p.id, status: p.status === "ACTIVE" ? "INACTIVE" : "ACTIVE" });
      toast.success(p.status === "ACTIVE" ? "Plan deactivated (hidden for new purchases)" : "Plan activated");
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to update status");
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    try {
      const res = await api<{ retired: boolean; deleted: boolean }>(`/api/products?id=${deleting.id}`, { method: "DELETE" });
      toast.success(res.deleted
        ? `Plan ${deleting.code} deleted`
        : `Plan ${deleting.code} retired (in use by subscriptions/vouchers — history preserved)`);
      setDeleting(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete plan");
    }
  };

  const shown = products?.filter((p) => statusFilter === "ALL" || p.status === statusFilter) ?? [];
  const countOf = (s: "ACTIVE" | "INACTIVE") => products?.filter((p) => p.status === s).length ?? 0;
  const statusTabs: { key: "ACTIVE" | "INACTIVE" | "ALL"; label: string }[] = [
    { key: "ACTIVE", label: `Active (${countOf("ACTIVE")})` },
    { key: "INACTIVE", label: `Retired (${countOf("INACTIVE")})` },
    { key: "ALL", label: `All (${products?.length ?? 0})` },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <nav aria-label="Plan status filter" className="flex items-center gap-1">
          {statusTabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setStatusFilter(t.key)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${statusFilter === t.key ? "bg-emerald-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <span className="text-xs text-muted-foreground">{shown.length} shown · retail/wholesale pricing = channel margin · versioned terms</span>
        {canWrite ? (
          <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> New plan
          </Button>
        ) : null}
      </div>
      <ErrorNote message={fupError} />

      {loading ? <Spinner /> : !products?.length ? (
        <EmptyState title="No plans yet" hint={canWrite ? "Create the first plan with New plan" : undefined} />
      ) : shown.length === 0 ? (
        <EmptyState title={`No ${statusFilter === "INACTIVE" ? "retired" : statusFilter === "ACTIVE" ? "active" : ""} plans`} hint="Switch the status filter to see the rest of the catalogue" />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {shown.map((p) => {
            const margin = p.wholesaleNaira != null ? p.retailNaira - p.wholesaleNaira : null;
            return (
              <Card key={p.id} className="shadow-sm">
                <CardContent className="p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-slate-800">{p.name}</p>
                      <p className="text-xs text-muted-foreground">{p.code} · v{p.version}</p>
                    </div>
                    <StatusBadge status={p.status} />
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <p className="text-xl font-semibold text-emerald-700">{naira(p.retailNaira, false)}</p>
                    {p.wholesaleNaira ? (
                      <p className="text-xs text-muted-foreground">
                        wholesale {naira(p.wholesaleNaira, false)}
                        {margin != null ? <span className="text-emerald-600"> · margin {naira(margin, false)}/unit</span> : null}
                      </p>
                    ) : null}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Badge variant="outline" className="bg-slate-50 text-[10px]">{p.category.replace(/_/g, " ")}</Badge>
                    <Badge variant="outline" className="bg-slate-50 text-[10px]">
                      {p.validityHours ? `${p.validityHours}h` : `${p.validityDays ?? 30}d`}
                    </Badge>
                    <Badge variant="outline" className="bg-slate-50 text-[10px]">{kbps(p.downloadKbps)} ↓</Badge>
                    {p.allowanceGb ? (
                      <Badge variant="outline" className="bg-slate-50 text-[10px]">{p.allowanceGb} GB fixed</Badge>
                    ) : (
                      <Badge variant="outline" className="bg-emerald-50 text-[10px] text-emerald-700"><InfinityIcon className="mr-0.5 inline h-3 w-3" /> unlimited</Badge>
                    )}
                    {p.rolloverEnabled && p.allowanceGb ? (
                      <Badge variant="outline" className="bg-sky-50 text-[10px] text-sky-700">rollover{p.rolloverMaxGb ? ` ≤ ${p.rolloverMaxGb}GB` : ""}</Badge>
                    ) : null}
                    {p.fup ? <Badge variant="outline" className="bg-amber-50 text-[10px] text-amber-700">FUP {p.fup.code}</Badge> : null}
                    {p.appScope?.length ? (
                      <Badge variant="outline" className="bg-purple-50 text-[10px] text-purple-700">{p.appScope.map((k) => SOCIAL_APPS[k as keyof typeof SOCIAL_APPS]?.label ?? k).join(" + ")} only</Badge>
                    ) : null}
                  </div>
                  <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{p.terms ?? p.description ?? ""}</p>
                  <div className="mt-2 flex justify-between border-t pt-2 text-[11px] text-muted-foreground">
                    <span>{p.activeSubs} active subs</span>
                    <span>{p.vouchersIssued} vouchers issued</span>
                    <span>from {fmtDate(p.effectiveFrom)}</span>
                  </div>
                  {canWrite ? (
                    <div className="mt-2 flex items-center gap-1.5 border-t pt-2">
                      <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setEditing(p)}>
                        <Pencil className="mr-1 h-3 w-3" /> Edit
                      </Button>
                      <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => toggleStatus(p)}>
                        <Power className="mr-1 h-3 w-3" /> {p.status === "ACTIVE" ? "Deactivate" : "Activate"}
                      </Button>
                      <Button variant="outline" size="sm" className="ml-auto h-7 border-red-200 text-xs text-red-600 hover:bg-red-50 hover:text-red-700" onClick={() => setDeleting(p)}>
                        <Trash2 className="mr-1 h-3 w-3" /> Delete
                      </Button>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <ProductFormDialog
        open={createOpen || !!editing}
        product={editing}
        fups={fups}
        onClose={() => { setCreateOpen(false); setEditing(null); }}
        onSaved={() => { setCreateOpen(false); setEditing(null); load(); }}
      />

      <Dialog open={!!deleting} onOpenChange={(v) => { if (!v) setDeleting(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete plan {deleting?.code}?</DialogTitle>
            <DialogDescription>
              {deleting?.name} — if this plan has subscriptions, vouchers or batches it will be
              retired (INACTIVE) instead of deleted, so customer history stays intact.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="destructive" onClick={confirmDelete}>Delete / retire</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ProductFormDialog({ open, product, fups, onClose, onSaved }: {
  open: boolean; product: Product | null; fups: FupOption[]; onClose: () => void; onSaved: () => void;
}) {
  const isEdit = !!product;
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  // Client mirror of the server-side rollover exclusion gate (src/lib/rollover.ts):
  // free, promotional, unlimited, bonus, complimentary, reward plans, bundles and
  // allocations never roll over — the toggle is disabled with the reason spelled out.
  const rolloverBlock: string | null =
    ["PROMOTIONAL", "COMPLIMENTARY", "UNLIMITED"].includes(form.category)
      ? `Rollover never applies to ${form.category.toLowerCase()} plans — excluded category.`
      : form.retailNaira !== "" && Number(form.retailNaira) === 0
        ? "Rollover never applies to free plans (retail price ₦0)."
        : form.allowanceGb === ""
          ? "Rollover never applies to unlimited plans (no data allowance to bank)."
          : null;

  // Prefill when editing, reset when creating
  useEffect(() => {
    if (!open) return;
    setError(null);
    if (product) {
      setForm({
        code: product.code, name: product.name, category: product.category,
        retailNaira: String(product.retailNaira),
        wholesaleNaira: product.wholesaleNaira != null ? String(product.wholesaleNaira) : "",
        minRetailNaira: product.minRetailNaira != null ? String(product.minRetailNaira) : "",
        maxRetailNaira: product.maxRetailNaira != null ? String(product.maxRetailNaira) : "",
        validityDays: product.validityDays != null ? String(product.validityDays) : "",
        validityHours: product.validityHours != null ? String(product.validityHours) : "",
        billingCycle: product.billingCycle ?? "",
        rolloverEnabled: product.rolloverEnabled,
        rolloverMaxGb: product.rolloverMaxGb != null ? String(product.rolloverMaxGb) : "",
        downloadKbps: product.downloadKbps != null ? String(product.downloadKbps) : "",
        uploadKbps: product.uploadKbps != null ? String(product.uploadKbps) : "",
        allowanceGb: product.allowanceGb != null ? String(product.allowanceGb) : "",
        fupPolicyId: product.fup ? (fups.find((f) => f.code === product.fup?.code)?.id ?? "") : "",
        terms: product.terms ?? "", serviceCategories: [...product.serviceCategories],
        appScope: [...(product.appScope ?? [])],
        description: product.description ?? "",
      });
    } else {
      setForm({ ...EMPTY_FORM, serviceCategories: [] });
    }
  }, [open, product, fups]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const commercial = {
        category: form.category,
        description: isEdit ? form.description : (form.description || undefined),
        retailNaira: Number(form.retailNaira),
        wholesaleNaira: form.wholesaleNaira === "" ? null : Number(form.wholesaleNaira),
        minRetailNaira: form.minRetailNaira === "" ? null : Number(form.minRetailNaira),
        maxRetailNaira: form.maxRetailNaira === "" ? null : Number(form.maxRetailNaira),
        validityDays: form.validityDays === "" ? null : Number(form.validityDays),
        validityHours: form.validityHours === "" ? null : Number(form.validityHours),
        downloadKbps: form.downloadKbps === "" ? null : Number(form.downloadKbps),
        uploadKbps: form.uploadKbps === "" ? null : Number(form.uploadKbps),
        allowanceGb: form.allowanceGb === "" ? null : Number(form.allowanceGb),
        billingCycle: form.billingCycle === "" ? null : form.billingCycle,
        rolloverEnabled: form.rolloverEnabled && !rolloverBlock, // excluded categories never roll (server enforces too)
        rolloverMaxGb: form.rolloverEnabled && !rolloverBlock && form.rolloverMaxGb !== "" ? Number(form.rolloverMaxGb) : null,
        fupPolicyId: form.fupPolicyId && form.fupPolicyId !== "NONE" ? form.fupPolicyId : null,
        terms: form.terms || null,
        serviceCategories: form.category === "SOCIAL" ? ["HOTSPOT"] : form.serviceCategories,
        appScope: form.category === "SOCIAL" ? form.appScope : undefined,
      };
      if (isEdit) {
        await patch("/api/products", { id: product!.id, name: form.name, ...commercial });
        toast.success("Plan updated — commercial changes bump the version");
      } else {
        await post("/api/products", { code: form.code, name: form.name, ...commercial });
        toast.success("Plan created with version 1 snapshot");
      }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : isEdit ? "Update failed" : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? `Edit plan — ${product?.code} (v${product?.version})` : "New plan"}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? "Retail/wholesale pricing, speeds, validity and allowance define the plan margin; commercial edits create a new version snapshot."
              : "Define the plan catalogue entry — pricing, speeds, validity and channel margin."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid max-h-[60vh] gap-3 overflow-y-auto sm:grid-cols-2 pr-1">
          <div className="space-y-1.5">
            <Label>Code</Label>
            <Input value={form.code} disabled={isEdit} onChange={(e) => set("code", e.target.value)} placeholder="PRD-NEW-PLAN" />
            {isEdit ? <p className="text-[10px] text-muted-foreground">Code is immutable after creation</p> : null}
          </div>
          <div className="space-y-1.5">
            <Label>Name</Label>
            <Input value={form.name} onChange={(e) => set("name", e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Category</Label>
            <Select value={form.category} onValueChange={(v) => set("category", v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="FIXED_DATA">Fixed data</SelectItem>
                <SelectItem value="UNLIMITED">Unlimited</SelectItem>
                <SelectItem value="SPEED_RATED">Speed-rated</SelectItem>
                <SelectItem value="HYBRID">Hybrid</SelectItem>
                <SelectItem value="TIME_BASED">Time-based</SelectItem>
                <SelectItem value="PROMOTIONAL">Promotional</SelectItem>
                <SelectItem value="COMPLIMENTARY">Complimentary</SelectItem>
                <SelectItem value="SOCIAL">Social (app-scoped, hotspot only)</SelectItem>
              </SelectContent>
            </Select>
            {form.category === "SOCIAL" ? (
              <p className="text-[10px] text-muted-foreground">Hotspot customers only — the bundle powers exactly the selected apps.</p>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Label>Retail price (₦)</Label>
            <Input type="number" value={form.retailNaira} onChange={(e) => set("retailNaira", e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Wholesale price (₦, optional)</Label>
            <Input type="number" value={form.wholesaleNaira} onChange={(e) => set("wholesaleNaira", e.target.value)} />
            <p className="text-[10px] text-muted-foreground">Agent channel cost — retail minus wholesale is the margin</p>
          </div>
          <div className="space-y-1.5">
            <Label>Agent retail floor (₦, optional)</Label>
            <Input type="number" value={form.minRetailNaira} onChange={(e) => set("minRetailNaira", e.target.value)} />
            <p className="text-[10px] text-muted-foreground">Lowest price an agent may set at sale (blank = no floor)</p>
          </div>
          <div className="space-y-1.5">
            <Label>Agent retail ceiling (₦, optional)</Label>
            <Input type="number" value={form.maxRetailNaira} onChange={(e) => set("maxRetailNaira", e.target.value)} />
            <p className="text-[10px] text-muted-foreground">Highest price an agent may set at sale (blank = no ceiling)</p>
          </div>
          <div className="space-y-1.5">
            <Label>Validity (days)</Label>
            <Input type="number" value={form.validityDays} onChange={(e) => set("validityDays", e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Validity (hours, time-based)</Label>
            <Input type="number" value={form.validityHours} onChange={(e) => set("validityHours", e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Download (kbps)</Label>
            <Input type="number" value={form.downloadKbps} onChange={(e) => set("downloadKbps", e.target.value)} placeholder="10240" />
          </div>
          <div className="space-y-1.5">
            <Label>Upload (kbps)</Label>
            <Input type="number" value={form.uploadKbps} onChange={(e) => set("uploadKbps", e.target.value)} placeholder="4096" />
          </div>
          <div className="space-y-1.5">
            <Label>Allowance (GB, empty = unlimited)</Label>
            <Input type="number" value={form.allowanceGb} onChange={(e) => set("allowanceGb", e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Billing cycle (drives rollover grace unit)</Label>
            <Select value={form.billingCycle || "AUTO"} onValueChange={(v) => set("billingCycle", v === "AUTO" ? "" : v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="AUTO">Auto (from validity)</SelectItem>
                <SelectItem value="DAILY">Daily — rollover grace in hours</SelectItem>
                <SelectItem value="WEEKLY">Weekly — rollover grace in days</SelectItem>
                <SelectItem value="MONTHLY">Monthly — rollover grace in days</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 sm:col-span-2 rounded-lg border px-3 py-2.5">
            <label className="flex items-center gap-2 text-xs font-medium">
              <input
                type="checkbox"
                checked={form.rolloverEnabled && !rolloverBlock}
                disabled={!!rolloverBlock}
                onChange={(e) => setForm((f) => ({ ...f, rolloverEnabled: e.target.checked }))}
              />
              Allow rollover of unused data into the next cycle
            </label>
            {rolloverBlock ? (
              <p className="mt-1.5 text-[10px] leading-relaxed text-amber-700">{rolloverBlock} Bonus/reward grants, bundles and admin allocations are excluded server-side as well.</p>
            ) : form.rolloverEnabled ? (
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Rollover cap (GB per cycle, empty = no cap)</Label>
                  <Input type="number" value={form.rolloverMaxGb} onChange={(e) => set("rolloverMaxGb", e.target.value)} placeholder="e.g. 10" />
                </div>
                <p className="text-[10px] leading-relaxed text-muted-foreground self-end">
                  Rolled-over data stays usable for a configurable grace period — hours for daily plans, days for weekly/monthly (Settings → BILLING → rollover_grace_*). Never applies to free, promotional, unlimited, bonus, complimentary, reward plans, bundles or allocations.
                </p>
              </div>
            ) : (
              <p className="mt-1 text-[10px] text-muted-foreground">Unused allowance is forfeited at cycle end when this is off.</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>FUP policy</Label>
            <Select value={form.fupPolicyId || "NONE"} onValueChange={(v) => set("fupPolicyId", v === "NONE" ? "" : v)}>
              <SelectTrigger><SelectValue placeholder="None" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="NONE">None (no fair usage cap)</SelectItem>
                {fups.map((f) => <SelectItem key={f.id} value={f.id}>{f.code} — {f.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Description</Label>
            <Input value={form.description} onChange={(e) => set("description", e.target.value)} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Customer categories allowed</Label>
            <div className="flex flex-wrap gap-3 rounded-lg border px-3 py-2">
              {["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY", "HOTSPOT"].map((c) => (
                <label key={c} className="flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    disabled={form.category === "SOCIAL"}
                    checked={form.category === "SOCIAL" ? c === "HOTSPOT" : form.serviceCategories.includes(c)}
                    onChange={(e) => setForm((f) => ({
                      ...f,
                      serviceCategories: e.target.checked ? [...f.serviceCategories, c] : f.serviceCategories.filter((x) => x !== c),
                    }))}
                  />
                  {c}
                </label>
              ))}
              <span className="text-[10px] text-muted-foreground">{form.category === "SOCIAL" ? "locked to HOTSPOT for social bundles" : "none = all categories"}</span>
            </div>
          </div>
          {form.category === "SOCIAL" ? (
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Apps this bundle powers</Label>
              <div className="flex flex-wrap gap-3 rounded-lg border border-purple-200 bg-purple-50/40 px-3 py-2">
                {SOCIAL_APP_KEYS.map((k) => (
                  <label key={k} className="flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={form.appScope.includes(k)}
                      onChange={(e) => setForm((f) => ({
                        ...f,
                        appScope: e.target.checked ? [...f.appScope, k] : f.appScope.filter((x) => x !== k),
                      }))}
                    />
                    {SOCIAL_APPS[k].label}
                  </label>
                ))}
              </div>
              <p className="text-[10px] text-muted-foreground">
                Enforced on the NAS per hotspot session via a managed RouterOS ruleset (TLS SNI matching — HTTPS traffic only, best-effort where apps share CDNs). List: hfx-social-&lt;scope-hash&gt;.
              </p>
            </div>
          ) : null}
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Terms (disclosed before purchase)</Label>
            <Textarea rows={3} value={form.terms} onChange={(e) => set("terms", e.target.value)} />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            className="bg-emerald-600 hover:bg-emerald-700"
            disabled={busy || !form.name || !form.retailNaira || (!isEdit && !form.code)}
            onClick={submit}
          >
            {busy ? (isEdit ? "Saving..." : "Creating...") : isEdit ? "Save changes" : "Create plan"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
