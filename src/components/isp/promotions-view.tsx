"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { naira, fmtDate, fmtDateTime } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard, SectionTitle } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import {
  Popover, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { Megaphone, RefreshCcw, Gift, ChevronsUpDown, Check } from "lucide-react";

type Promo = {
  id: string; code: string; name: string; description?: string; status: string;
  eligibility: any; entitlementType: string; entitlement: any;
  startsAt: string; endsAt: string; maxRedemptions: number | null; allocatedCount: number;
  budgetNaira: number | null; approvalRequired: boolean; createdBy: string; entitlementCount: number;
  channels: string[]; discountType: string | null; discountValue: number | null;
  maxPerDevice: number | null; redemptionCount: number; isWalkin: boolean;
};
type EntitlementRow = {
  id: string; promotion?: string; code?: string; customer: string; customerCode: string;
  subscription?: string; type: string; grantedGb: number; usedGb: number; status: string;
  grantedBy: string; grantedAt: string; expiresAt?: string;
};
type RedemptionRow = {
  id: string; promotion?: string; code?: string; payment: string | null; paymentStatus: string | null;
  device: string | null; channel: string; discountNaira: number; bonusGb: number;
  status: string; createdAt: string;
};
type Data = { promotions: Promo[]; entitlements: EntitlementRow[]; redemptions: RedemptionRow[] };

function discountBadge(p: Promo): string | null {
  if (p.discountType === "PERCENT" && p.discountValue) return `${p.discountValue}% off`;
  if (p.discountType === "FIXED" && p.discountValue) return `₦${(p.discountValue / 100).toLocaleString("en-NG")} off`;
  return null;
}

export function PromotionsView({ me }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [allocFor, setAllocFor] = useState<Promo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("promotions.write");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<Data>("/api/promotions"));
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load promotions");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(load, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const setStatus = async (id: string, status: string) => {
    try {
      await post("/api/promotions", { action: "SET_STATUS", promotionId: id, status });
      toast.success(`Promotion ${status.toLowerCase()}`);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Active promotions" value={data?.promotions.filter((p) => p.status === "ACTIVE").length ?? 0} />
        <StatCard label="Live entitlements" value={data?.entitlements.filter((e) => e.status === "ACTIVE").length ?? 0} sub="granted and unexpired" />
        <StatCard label="Total grants" value={data?.entitlements.length ?? 0} />
        <StatCard label="Bulk approval required" value={data?.promotions.filter((p) => p.approvalRequired).length ?? 0} sub="approval-flagged" accent="text-amber-600" />
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Promotional entitlements are separate from wallet and non-cashable</span>
        {canWrite ? (
          <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <Megaphone className="h-4 w-4" /> New promotion
          </Button>
        ) : null}
      </div>

      {loading ? <Spinner /> : (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            {data && data.promotions.length > 0 ? data.promotions.map((p) => (
              <div key={p.id} className="rounded-xl border bg-white p-4 shadow-sm">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-slate-800">{p.name}</p>
                    <p className="text-xs text-muted-foreground">{p.code} · by {p.createdBy}</p>
                  </div>
                  <StatusBadge status={p.status} />
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">{p.description}</p>
                <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                  {p.isWalkin ? <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-emerald-700">walk-in auto-apply</span> : null}
                  {discountBadge(p) ? <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700">{discountBadge(p)}</span> : null}
                  <span className="rounded border bg-slate-50 px-1.5 py-0.5">{p.entitlementType}</span>
                  {p.entitlement.dataMb ? <span className="rounded border bg-emerald-50 px-1.5 py-0.5 text-emerald-700">{(p.entitlement.dataMb / 1024).toFixed(1)} GB</span> : null}
                  {p.entitlement.speedKbps ? <span className="rounded border bg-slate-50 px-1.5 py-0.5">{p.entitlement.speedKbps} kbps boost</span> : null}
                  <span className="rounded border bg-slate-50 px-1.5 py-0.5">{p.entitlement.validityDays}d validity</span>
                  {p.eligibility.customerTypes?.length ? <span className="rounded border bg-slate-50 px-1.5 py-0.5">{p.eligibility.customerTypes.join("/")}</span> : null}
                  {p.eligibility.planCodes?.length ? <span className="rounded border bg-slate-50 px-1.5 py-0.5">plans: {p.eligibility.planCodes.join(", ")}</span> : null}
                  {p.eligibility.nasCodes?.length ? <span className="rounded border bg-slate-50 px-1.5 py-0.5">NAS: {p.eligibility.nasCodes.join(", ")}</span> : null}
                  {p.maxPerDevice ? <span className="rounded border bg-slate-50 px-1.5 py-0.5">≤{p.maxPerDevice}/device</span> : null}
                  {p.approvalRequired ? <span className="rounded border bg-amber-50 px-1.5 py-0.5 text-amber-700">approval required</span> : null}
                </div>
                <div className="mt-2 flex items-center justify-between border-t pt-2 text-[11px] text-muted-foreground">
                  <span>{fmtDate(p.startsAt)} → {fmtDate(p.endsAt)}</span>
                  <span>{p.allocatedCount}{p.maxRedemptions ? ` / ${p.maxRedemptions}` : ""} allocated{p.isWalkin && p.redemptionCount ? ` · ${p.redemptionCount} walk-in` : ""}</span>
                </div>
                {canWrite ? (
                  <div className="mt-2 flex gap-2">
                    {p.status === "ACTIVE" && !p.isWalkin ? (
                      <Button size="sm" variant="outline" className="h-7" onClick={() => setAllocFor(p)}>
                        <Gift className="h-3.5 w-3.5" /> Allocate
                      </Button>
                    ) : null}
                    <Button size="sm" variant="outline" className="h-7"
                      onClick={() => setStatus(p.id, p.status === "ACTIVE" ? "PAUSED" : "ACTIVE")}>
                      {p.status === "ACTIVE" ? "Pause" : "Activate"}
                    </Button>
                  </div>
                ) : null}
              </div>
            )) : loadError ? (
              <div className="flex items-center gap-3 md:col-span-2">
                <div className="flex-1"><ErrorNote message="Couldn't load promotions — check your connection and try again." /></div>
                <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
              </div>
            ) : <EmptyState title="No promotions yet" hint={canWrite ? "Create the first promotion with New promotion" : undefined} />}
          </div>

          <div className="rounded-xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3">
              <SectionTitle>Entitlement grants (separate from wallet)</SectionTitle>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer</TableHead>
                  <TableHead>Promotion</TableHead>
                  <TableHead>Grant</TableHead>
                  <TableHead>Usage</TableHead>
                  <TableHead>Granted by</TableHead>
                  <TableHead>Expires</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loadError ? (
                  <TableRow>
                    <TableCell colSpan={7}>
                      <div className="flex items-center gap-3">
                        <div className="flex-1"><ErrorNote message="Couldn't load promotions — check your connection and try again." /></div>
                        <Button size="sm" variant="outline" onClick={load}>Retry</Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : !data?.entitlements.length ? (
                  <TableRow><TableCell colSpan={7}><EmptyState title="No grants yet" hint="Allocate an active promotion to a customer" /></TableCell></TableRow>
                ) : data.entitlements.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell>
                      <p className="text-sm">{e.customer}</p>
                      <p className="text-xs text-muted-foreground">{e.customerCode}</p>
                    </TableCell>
                    <TableCell className="text-sm">{e.promotion}</TableCell>
                    <TableCell className="text-sm tabular-nums">{e.grantedGb} GB</TableCell>
                    <TableCell className="text-sm tabular-nums">{e.usedGb} GB</TableCell>
                    <TableCell className="text-xs">{e.grantedBy}</TableCell>
                    <TableCell className="text-xs">{fmtDate(e.expiresAt)}</TableCell>
                    <TableCell><StatusBadge status={e.status} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="rounded-xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3">
              <SectionTitle>Walk-in redemptions (captive portal channel)</SectionTitle>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Promotion</TableHead>
                  <TableHead>Payment</TableHead>
                  <TableHead>Device</TableHead>
                  <TableHead>Discount</TableHead>
                  <TableHead>Bonus</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!data?.redemptions.length ? (
                  <TableRow><TableCell colSpan={7}><EmptyState title="No walk-in redemptions yet" hint="Walk-in promos redeem automatically when a visitor buys on the portal" /></TableCell></TableRow>
                ) : data.redemptions.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-sm">{r.promotion}<p className="text-xs text-muted-foreground">{r.code}</p></TableCell>
                    <TableCell className="text-xs">{r.payment ?? "—"}<p className="text-muted-foreground">{r.paymentStatus ?? ""}</p></TableCell>
                    <TableCell className="max-w-36 truncate text-xs">{r.device ?? "—"}</TableCell>
                    <TableCell className="text-sm tabular-nums">{r.discountNaira ? `₦${r.discountNaira.toLocaleString("en-NG")}` : "—"}</TableCell>
                    <TableCell className="text-sm tabular-nums">{r.bonusGb ? `${r.bonusGb} GB` : "—"}</TableCell>
                    <TableCell className="text-xs">{fmtDate(r.createdAt)}</TableCell>
                    <TableCell><StatusBadge status={r.status} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}

      <CreatePromoDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={() => { load(); setCreateOpen(false); }} />
      <AllocateDialog promo={allocFor} onClose={() => setAllocFor(null)} onDone={() => { setAllocFor(null); load(); }} />
    </div>
  );
}

function CreatePromoDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({
    code: "", name: "", description: "", entitlementType: "DATA", dataGb: "5",
    validityDays: "14", maxRedemptions: "50", budgetNaira: "",
    approvalRequired: false, custResidential: true, custSme: false, custEnterprise: false,
    status: "DRAFT",
    walkin: false, discountType: "PERCENT", discountValue: "20", maxPerDevice: "1",
    planTarget: "",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const types = [form.custResidential && "RESIDENTIAL", form.custSme && "SME", form.custEnterprise && "ENTERPRISE"].filter(Boolean) as string[];
      const walkin = form.walkin;
      await post("/api/promotions", {
        action: "CREATE",
        code: form.code, name: form.name, description: form.description || undefined,
        status: form.status,
        eligibility: {
          ...(walkin ? {} : { customerTypes: types }),
          ...(walkin && form.planTarget.trim() ? { planCodes: form.planTarget.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
        },
        entitlementType: walkin ? (Number(form.dataGb) > 0 ? "DATA" : "NONE") : form.entitlementType,
        entitlement: { dataMb: Number(form.dataGb) * 1024, validityDays: Number(form.validityDays) },
        maxRedemptions: Number(form.maxRedemptions),
        budgetNaira: form.budgetNaira ? Number(form.budgetNaira) : undefined,
        approvalRequired: walkin ? false : form.approvalRequired,
        ...(walkin ? {
          channels: ["WALKIN"],
          discountType: form.discountType,
          discountValue: Number(form.discountValue),
          maxPerDevice: form.maxPerDevice ? Number(form.maxPerDevice) : undefined,
        } : {}),
      });
      toast.success(walkin ? "Walk-in promo created — it auto-applies on the portal once ACTIVE" : "Promotion created (DRAFT until activated)");
      onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>New promotion</DialogTitle></DialogHeader>
        <div className="grid max-h-[60vh] gap-3 overflow-y-auto pr-1 sm:grid-cols-2">
          <div className="space-y-1.5"><Label htmlFor="promo-code">Code</Label><Input id="promo-code" value={form.code} onChange={(e) => set("code", e.target.value)} placeholder="PROMO-DEC-BONUS" /></div>
          <div className="space-y-1.5"><Label htmlFor="promo-name">Name</Label><Input id="promo-name" value={form.name} onChange={(e) => set("name", e.target.value)} /></div>
          <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="promo-description">Description</Label><Textarea id="promo-description" rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} /></div>
          {!form.walkin ? (
            <div className="space-y-1.5"><Label htmlFor="promo-entitlement-type">Entitlement type</Label>
              <Select value={form.entitlementType} onValueChange={(v) => set("entitlementType", v)}>
                <SelectTrigger id="promo-entitlement-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="DATA">Data bonus</SelectItem>
                  <SelectItem value="SPEED">Speed boost</SelectItem>
                  <SelectItem value="TIME">Extra time</SelectItem>
                  <SelectItem value="COMBINED">Combined</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="space-y-1.5"><Label htmlFor="promo-data-gb">Data grant (GB, 0 = none)</Label><Input id="promo-data-gb" type="number" value={form.dataGb} onChange={(e) => set("dataGb", e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="promo-validity-days">Validity (days)</Label><Input id="promo-validity-days" type="number" value={form.validityDays} onChange={(e) => set("validityDays", e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="promo-max-redemptions">Max redemptions</Label><Input id="promo-max-redemptions" type="number" value={form.maxRedemptions} onChange={(e) => set("maxRedemptions", e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="promo-budget">Budget (₦, optional)</Label><Input id="promo-budget" type="number" value={form.budgetNaira} onChange={(e) => set("budgetNaira", e.target.value)} /></div>
          {form.walkin ? (
            <>
              <div className="space-y-1.5"><Label htmlFor="promo-discount-type">Price discount</Label>
                <Select value={form.discountType} onValueChange={(v) => set("discountType", v)}>
                  <SelectTrigger id="promo-discount-type"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="PERCENT">Percent off (%)</SelectItem>
                    <SelectItem value="FIXED">Fixed amount off (kobo)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5"><Label htmlFor="promo-discount-value">Discount value ({form.discountType === "PERCENT" ? "% 1-99" : "kobo ≥ 100"})</Label><Input id="promo-discount-value" type="number" value={form.discountValue} onChange={(e) => set("discountValue", e.target.value)} /></div>
              <div className="space-y-1.5"><Label htmlFor="promo-max-per-device">Max per device</Label><Input id="promo-max-per-device" type="number" value={form.maxPerDevice} onChange={(e) => set("maxPerDevice", e.target.value)} /></div>
              <div className="space-y-1.5"><Label htmlFor="promo-plan-target">Plan codes (comma-separated, empty = all)</Label><Input id="promo-plan-target" value={form.planTarget ?? ""} onChange={(e) => set("planTarget", e.target.value)} placeholder="PRD-DAY-PASS, PRD-NIGHT-OWL" /></div>
            </>
          ) : (
            <div className="space-y-1.5">
              <Label>Eligible customer types</Label>
              <div className="space-y-1.5 rounded-lg border px-3 py-2">
                <label className="flex items-center gap-2 text-xs"><Checkbox checked={form.custResidential} onCheckedChange={(v) => set("custResidential", !!v)} /> Residential</label>
                <label className="flex items-center gap-2 text-xs"><Checkbox checked={form.custSme} onCheckedChange={(v) => set("custSme", !!v)} /> SME</label>
                <label className="flex items-center gap-2 text-xs"><Checkbox checked={form.custEnterprise} onCheckedChange={(v) => set("custEnterprise", !!v)} /> Enterprise</label>
              </div>
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Governance</Label>
            <div className="space-y-1.5 rounded-lg border px-3 py-2">
              <label className="flex items-center gap-2 text-xs font-medium"><Checkbox checked={form.walkin} onCheckedChange={(v) => set("walkin", !!v)} /> Walk-in portal promo (auto-applied at checkout)</label>
              {form.walkin ? (
                <p className="text-[11px] text-muted-foreground">Applied automatically to portal purchases — no approval gate, customer-type criteria or allocation.</p>
              ) : (
                <label className="flex items-center gap-2 text-xs"><Checkbox checked={form.approvalRequired} onCheckedChange={(v) => set("approvalRequired", !!v)} /> Approval required</label>
              )}
              <label className="flex items-center gap-2 text-xs"><Checkbox checked={form.status === "ACTIVE"} onCheckedChange={(v) => set("status", v ? "ACTIVE" : "DRAFT")} /> Activate immediately</label>
            </div>
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.code || !form.name} onClick={submit}>
            {busy ? "Creating..." : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AllocateDialog({ promo, onClose, onDone }: { promo: Promo | null; onClose: () => void; onDone: () => void }) {
  const [accounts, setAccounts] = useState<{ id: string; label: string; type: string }[]>([]);
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ grantedGb: number } | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [optsError, setOptsError] = useState<string | null>(null);

  const loadOptions = useCallback(() => {
    if (!promo) return;
    setResult(null);
    setAccountId("");
    setOptsError(null);
    api<{ customers: any[] }>("/api/customers?pageSize=100").then((d) =>
      setAccounts(d.customers.filter((c) => c.accountId).map((c) => ({ id: c.accountId!, label: `${c.name} (${c.accountNumber}) · ${c.type}`, type: c.type }))),
    ).catch(() => setOptsError("Couldn't load options"));
  }, [promo]);

  useEffect(() => {
    loadOptions();
  }, [loadOptions]);

  if (!promo) return null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ grantedGb: number }>("/api/promotions", { action: "ALLOCATE", promotionId: promo.id, accountId });
      setResult(res);
      toast.success(`Granted ${res.grantedGb}GB promotional data — kept separate from wallet`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Allocation failed");
    } finally {
      setBusy(false);
    }
  };

  const selected = accounts.find((a) => a.id === accountId);

  return (
    <Dialog open={!!promo} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Allocate — {promo.name}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Customer account</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            {/* Searchable account picker (Popover + Command): 100+ customers need filtering by name, account number or type */}
            <Popover open={accountOpen} onOpenChange={setAccountOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" role="combobox" aria-expanded={accountOpen}
                  className="w-full justify-between font-normal">
                  <span className={`truncate ${selected ? "" : "text-muted-foreground"}`}>
                    {selected ? selected.label : "Search accounts..."}
                  </span>
                  <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                <Command>
                  <CommandInput placeholder="Type to search name, account no. or type..." />
                  <CommandList className="max-h-60">
                    <CommandEmpty>No account matches that search.</CommandEmpty>
                    <CommandGroup>
                      {accounts.map((a) => (
                        <CommandItem key={a.id} value={a.label} onSelect={() => { setAccountId(a.id); setAccountOpen(false); }}>
                          <Check className={`mr-1.5 h-4 w-4 ${a.id === accountId ? "opacity-100" : "opacity-0"}`} />
                          <span className="truncate">{a.label}</span>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>
          <p className="text-xs text-muted-foreground">
            Eligibility, redemption limits and duplicates are enforced server-side.
          </p>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !accountId} onClick={submit}>
            {busy ? "Allocating..." : "Allocate"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
