"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, post } from "@/lib/client";
import { naira, fmtDate } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "sonner";
import { RefreshCcw, Megaphone, Plus, Copy, ShieldCheck, Wallet, BarChart3, ReceiptText, Download, Pencil, Trash2 } from "lucide-react";

type Targeting = { customerTypes?: string[]; productCategories?: string[] };
type Analytics = {
  windowDays: number;
  totals: { impressions: number; clicks: number; ctr: number };
  bySurface: { surface: string; impressions: number; clicks: number; ctr: number }[];
  byCampaign: {
    campaignId: string; campaign: string; advertiser: string; status: string; pricingModel: string;
    window: { days: number; impressions: number; clicks: number; ctr: number; cpcRevenueKobo: number; windowSpendKobo: number };
    lifetime: { spendKobo: number; budgetKobo: number | null; budgetRemainingKobo: number | null; exhausted: boolean };
  }[];
};
type Billing = {
  windowDays: number;
  statements: {
    advertiserId: string; advertiser: string; status: string;
    campaigns: { campaignId: string; campaign: string; status: string; pricingModel: string; rateNaira: number;
      window: { impressions: number; clicks: number; spendNaira: number };
      lifetime: { impressions: number; clicks: number; spendNaira: number; budgetNaira: number | null; budgetRemainingNaira: number | null };
      reconciliation: {
        status: "RECONCILED" | "MISMATCH";
        counterSpendNaira: number; eventSpendNaira: number;
        counterImpressions: number; eventImpressions: number;
        counterClicks: number; eventClicks: number;
      };
    }[];
    lifetimeSpendNaira: number; windowSpendNaira: number;
  }[];
  totals: { lifetimeSpendNaira: number; windowSpendNaira: number };
  settlementNote: string;
};
type Data = {
  advertisers: {
    id: string; name: string; contactEmail?: string; status: string; notes?: string;
    campaigns: {
      id: string; name: string; status: string; startsAt?: string; endsAt?: string;
      budgetNaira: number | null; pricingModel: string; cpmNaira: number | null; cpcNaira: number | null;
      spendNaira: number; budgetRemainingNaira: number | null; targeting: Targeting; createdBy: string;
      approvedBy?: string; approvedAt?: string; notes?: string;
      placements: {
        id: string; name: string; surface: string; status: string;
        creativeTitle?: string; creativeBody?: string; creativeImageUrl?: string;
        createdBy?: string; approvedBy?: string; approvedAt?: string; note?: string;
        targetUrl?: string | null; weight?: number;
        impressions: number; clicks: number; ctr: number;
      }[];
    }[];
  }[];
};
type PlacementRow = Data["advertisers"][0]["campaigns"][0]["placements"][0];
type CampaignRow = Data["advertisers"][0]["campaigns"][0];
type AdvertiserRow = Data["advertisers"][0];
type EditPlacementPayload = { p: PlacementRow; campaignName: string };
type EditAdvertiserPayload = { a: AdvertiserRow };
type EditCampaignPayload = { c: CampaignRow; advertiserName: string };
type DeleteTarget = { kind: "advertiser" | "campaign" | "placement"; id: string; name: string; context?: string };

const CUSTOMER_TYPES = ["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY", "HOTSPOT"];
const PRODUCT_CATEGORIES = ["FIXED_DATA", "UNLIMITED", "SPEED_RATED", "HYBRID", "TIME_BASED", "PROMOTIONAL", "COMPLIMENTARY"];

export function AdvertisingView({ me }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [createOpen, setCreateOpen] = useState<null | "advertiser" | "campaign" | "placement">(null);
  const [rejectFor, setRejectFor] = useState<{ id: string; name: string } | null>(null);
  const [endFor, setEndFor] = useState<{ id: string; name: string } | null>(null);
  const [terminateFor, setTerminateFor] = useState<{ id: string; name: string } | null>(null);
  const [editFor, setEditFor] = useState<EditPlacementPayload | null>(null);
  const [editAdvertiserFor, setEditAdvertiserFor] = useState<EditAdvertiserPayload | null>(null);
  const [editCampaignFor, setEditCampaignFor] = useState<EditCampaignPayload | null>(null);
  const [deleteFor, setDeleteFor] = useState<DeleteTarget | null>(null);
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [billing, setBilling] = useState<Billing | null>(null);
  const [days, setDays] = useState("30");
  // FR-ADV-005 isolation: the advertising surface is gated by the dedicated
  // advertising.write permission (MARKETING_MANAGER + SUPER_ADMIN only) —
  // products.write no longer grants ad administration.
  const canWrite = me.permissions.includes("*") || me.permissions.includes("advertising.write");

  const load = useCallback(async (windowDays = days) => {
    setLoading(true);
    try {
      const [d, a, b] = await Promise.all([
        api<Data>("/api/advertising"),
        api<Analytics>(`/api/advertising/analytics?days=${windowDays}`),
        api<Billing>(`/api/advertising/billing?days=${windowDays}`),
      ]);
      setData(d); setAnalytics(a); setBilling(b);
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load advertising data");
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(() => load(days), 30_000);
    return () => window.clearInterval(timer);
  }, [load, days]);

  const setStatus = async (campaignId: string, status: string) => {
    try {
      await post("/api/advertising", { action: "SET_STATUS", campaignId, status });
      toast.success(`Campaign ${status.toLowerCase()}`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  // Advertiser lifecycle console — activation (PROSPECT → ACTIVE) is the
  // advertiser "approval" step; every move is a legal transition on the API.
  const setAdvertiserStatus = async (advertiserId: string, status: string) => {
    try {
      await post("/api/advertising", { action: "UPDATE_ADVERTISER", advertiserId, status });
      toast.success(`Advertiser ${status.toLowerCase()}`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  // Placement review console — approve (four-eyes) / reject / pause / resume.
  const setPlacementStatus = async (placementId: string, status: string) => {
    try {
      await post("/api/advertising", { action: "SET_PLACEMENT_STATUS", placementId, status });
      toast.success(`Placement ${status.toLowerCase()}`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  // Entity edit/delete console — full CRUD over the three advertising entities.
  // Edits prefill the same dialog used for creation and send only changed
  // fields (a material change on a reviewed entity re-enters four-eyes review
  // on the API); deletes are confirmed first and the API refuses any delete
  // that would orphan dependencies or destroy serving/billing history.
  const deleteEntity = async (target: DeleteTarget) => {
    const action = target.kind === "advertiser" ? "DELETE_ADVERTISER" : target.kind === "campaign" ? "DELETE_CAMPAIGN" : "DELETE_PLACEMENT";
    const idKey = target.kind === "advertiser" ? "advertiserId" : target.kind === "campaign" ? "campaignId" : "placementId";
    try {
      await post("/api/advertising", { action, [idKey]: target.id });
      toast.success(`${target.kind === "advertiser" ? "Advertiser" : target.kind === "campaign" ? "Campaign" : "Placement"} deleted`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    }
  };

  const campaigns = data?.advertisers.flatMap((a) => a.campaigns) ?? [];
  const totalImpressions = campaigns.reduce((b, c) => b + c.placements.reduce((x, p) => x + p.impressions, 0), 0);
  const totalClicks = campaigns.reduce((b, c) => b + c.placements.reduce((x, p) => x + p.clicks, 0), 0);
  const totalSpend = campaigns.reduce((s, c) => s + c.spendNaira, 0);
  const totalBudget = campaigns.reduce((s, c) => s + (c.budgetNaira ?? 0), 0);
  const budgetUtil = totalBudget ? Math.min(100, Math.round((totalSpend / totalBudget) * 100)) : null;

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
        <span className="font-medium">Isolation:</span> advertising is an isolated domain — ad administration carries its own permission and never touches subscriber or financial administration.
        <span className="font-medium"> Privacy:</span> customer-app ads serve only with explicit consent; impression/click events store an anonymised daily-rotating viewer hash, never IPs or customer identifiers.
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatCard label="Advertisers" value={data?.advertisers.length ?? 0} />
        <StatCard label="Campaigns" value={campaigns.length} />
        <StatCard label="Impressions" value={totalImpressions.toLocaleString()} sub="tracking" />
        <StatCard label="CTR" value={totalImpressions ? `${((totalClicks / totalImpressions) * 100).toFixed(2)}%` : "—"} sub={`${totalClicks} clicks`} />
        <StatCard label="Spend" value={naira(totalSpend, false)} sub={budgetUtil !== null ? `${budgetUtil}% of ${naira(totalBudget, false)} booked` : "no budgets set"} />
      </div>

      {/* Stage-8 analytics + billing: windowed performance and accrued-spend statements.
          Both endpoints serve advertising.read only and carry no subscriber identifiers (BR-042). */}
      <div className="space-y-3 rounded-lg border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800"><BarChart3 className="h-4 w-4 text-emerald-600" /> Performance window</p>
          <Select value={days} onValueChange={(v) => { setDays(v); load(v); }}>
            <SelectTrigger className="h-8 w-28 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="7">Last 7 days</SelectItem>
              <SelectItem value="30">Last 30 days</SelectItem>
              <SelectItem value="90">Last 90 days</SelectItem>
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">
            {analytics ? `${analytics.totals.impressions.toLocaleString()} impressions · ${analytics.totals.clicks.toLocaleString()} clicks · ${analytics.totals.ctr}% CTR` : "…"}
          </span>
        </div>
        {analytics ? (
          <div className="grid gap-3 lg:grid-cols-2">
            <div>
              <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-slate-500">By surface</p>
              <Table>
                <TableHeader><TableRow><TableHead className="h-8 text-xs">Surface</TableHead><TableHead className="h-8 text-xs">Impressions</TableHead><TableHead className="h-8 text-xs">Clicks</TableHead><TableHead className="h-8 text-xs">CTR</TableHead></TableRow></TableHeader>
                <TableBody>
                  {analytics.bySurface.map((s) => (
                    <TableRow key={s.surface}>
                      <TableCell className="py-1.5 text-xs">{s.surface.replace(/_/g, " ")}</TableCell>
                      <TableCell className="py-1.5 text-xs">{s.impressions.toLocaleString()}</TableCell>
                      <TableCell className="py-1.5 text-xs">{s.clicks.toLocaleString()}</TableCell>
                      <TableCell className="py-1.5 text-xs">{s.ctr}%</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div>
              <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-slate-500">By campaign (window)</p>
              {analytics.byCampaign.length === 0 ? (
                <p className="text-xs text-muted-foreground">No campaigns yet.</p>
              ) : (
                <Table>
                  <TableHeader><TableRow><TableHead className="h-8 text-xs">Campaign</TableHead><TableHead className="h-8 text-xs">Impr</TableHead><TableHead className="h-8 text-xs">Clicks</TableHead><TableHead className="h-8 text-xs">Spend</TableHead><TableHead className="h-8 text-xs">Budget left</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {analytics.byCampaign.map((c) => (
                      <TableRow key={c.campaignId}>
                        <TableCell className="py-1.5 text-xs"><span className="font-medium">{c.campaign}</span><span className="text-muted-foreground"> · {c.advertiser}</span></TableCell>
                        <TableCell className="py-1.5 text-xs">{c.window.impressions.toLocaleString()}</TableCell>
                        <TableCell className="py-1.5 text-xs">{c.window.clicks.toLocaleString()}</TableCell>
                        <TableCell className="py-1.5 text-xs">{naira(c.window.windowSpendKobo, true)}</TableCell>
                        <TableCell className="py-1.5 text-xs">{c.lifetime.budgetRemainingKobo !== null ? naira(c.lifetime.budgetRemainingKobo, true) : "no cap"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>
        ) : null}
        <div className="border-t pt-2">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800"><ReceiptText className="h-4 w-4 text-emerald-600" /> Advertiser billing statements</p>
            <Button size="sm" variant="outline" className="h-7 text-xs"
              onClick={() => { window.open(`/api/advertising/billing?days=${days}&format=csv`, "_blank"); toast.success("Statement export requested (audited)"); }}>
              <Download className="h-3 w-3" /> Export CSV
            </Button>
            <span className="text-[11px] text-muted-foreground">accrued spend — cash settlement is a later-phase feature</span>
          </div>
          {billing && billing.statements.length > 0 ? (
            <Table>
              <TableHeader><TableRow><TableHead className="h-8 text-xs">Advertiser</TableHead><TableHead className="h-8 text-xs">Campaigns</TableHead><TableHead className="h-8 text-xs">Ledger check</TableHead><TableHead className="h-8 text-xs">Spend ({billing.windowDays}d)</TableHead><TableHead className="h-8 text-xs">Accrued (lifetime)</TableHead></TableRow></TableHeader>
              <TableBody>
                {billing.statements.map((s) => {
                  const mismatches = s.campaigns.filter((campaign) => campaign.reconciliation.status !== "RECONCILED").length;
                  return (
                    <TableRow key={s.advertiserId}>
                      <TableCell className="py-1.5 text-xs"><span className="font-medium">{s.advertiser}</span> <StatusBadge status={s.status} /></TableCell>
                      <TableCell className="py-1.5 text-xs">{s.campaigns.length}</TableCell>
                      <TableCell className="py-1.5 text-xs">
                        {mismatches ? <StatusBadge status="MISMATCH" /> : <StatusBadge status="RECONCILED" />}
                        {mismatches ? <span className="ml-1 text-amber-700">{mismatches} campaign(s)</span> : null}
                      </TableCell>
                      <TableCell className="py-1.5 text-xs">{naira(s.windowSpendNaira, false)}</TableCell>
                      <TableCell className="py-1.5 text-xs">{naira(s.lifetimeSpendNaira, false)}</TableCell>
                    </TableRow>
                  );
                })}
                <TableRow>
                  <TableCell className="py-1.5 text-xs font-medium">Total</TableCell>
                  <TableCell className="py-1.5 text-xs">{billing.statements.reduce((n, s) => n + s.campaigns.length, 0)}</TableCell>
                  <TableCell className="py-1.5 text-xs">—</TableCell>
                  <TableCell className="py-1.5 text-xs font-medium">{naira(billing.totals.windowSpendNaira, false)}</TableCell>
                  <TableCell className="py-1.5 text-xs font-medium">{naira(billing.totals.lifetimeSpendNaira, false)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          ) : (
            <p className="text-xs text-muted-foreground">No billable campaigns yet.</p>
          )}
        </div>
        {billing?.statements.some((statement) => statement.campaigns.some((campaign) => campaign.reconciliation.status === "MISMATCH")) ? (
          <p className="text-xs font-medium text-amber-700">Billing reconciliation mismatch detected. Review the event ledger and placement counters before issuing or settling affected statements.</p>
        ) : null}
        <p className="text-[11px] text-muted-foreground">Accrued spend derives from immutable anonymised event rows; placement counters are checked against the ledger. No customer identifiers are included.</p>
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={() => load()} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="flex items-center gap-1 text-xs text-muted-foreground"><ShieldCheck className="h-3.5 w-3.5 text-emerald-600" /> approval workflow + four-eyes</span>
        <div className="ml-auto flex gap-1.5">
          {canWrite ? (
            <>
              <Button size="sm" variant="outline" onClick={() => setCreateOpen("advertiser")}><Plus className="h-3.5 w-3.5" /> Advertiser</Button>
              <Button size="sm" variant="outline" onClick={() => setCreateOpen("campaign")}><Plus className="h-3.5 w-3.5" /> Campaign</Button>
              <Button size="sm" variant="outline" onClick={() => setCreateOpen("placement")}><Plus className="h-3.5 w-3.5" /> Placement</Button>
            </>
          ) : null}
        </div>
      </div>

      {loading ? <Spinner /> : loadError ? (
        <div className="flex items-center gap-3">
          <div className="flex-1"><ErrorNote message="Couldn't load advertisers — check your connection and try again." /></div>
          <Button variant="outline" onClick={() => load()} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
        </div>
      ) : !data?.advertisers.length ? (
        <EmptyState title="No advertisers yet" />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {data.advertisers.map((adv) => (
            <Card key={adv.id} className="shadow-sm">
              <CardContent className="p-4">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
                      <Megaphone className="h-4 w-4 text-emerald-600" /> {adv.name}
                    </p>
                    <p className="text-xs text-muted-foreground">{adv.contactEmail ?? "no contact"}</p>
                  </div>
                  <div className="flex flex-col items-end gap-1.5">
                    <StatusBadge status={adv.status} />
                    {canWrite ? (
                      <div className="flex flex-wrap justify-end gap-1">
                        {adv.status === "PROSPECT" ? (
                          <Button size="sm" variant="outline" className="h-6 border-emerald-200 px-2 text-[10px] text-emerald-700 hover:bg-emerald-50"
                            onClick={() => setAdvertiserStatus(adv.id, "ACTIVE")}>Activate</Button>
                        ) : null}
                        {adv.status === "ACTIVE" ? (
                          <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => setAdvertiserStatus(adv.id, "PAUSED")}>Pause</Button>
                        ) : null}
                        {adv.status === "PAUSED" ? (
                          <Button size="sm" variant="outline" className="h-6 border-emerald-200 px-2 text-[10px] text-emerald-700 hover:bg-emerald-50"
                            onClick={() => setAdvertiserStatus(adv.id, "ACTIVE")}>Reactivate</Button>
                        ) : null}
                        {adv.status !== "TERMINATED" ? (
                          <Button size="sm" variant="outline" className="h-6 border-red-200 px-2 text-[10px] text-red-600 hover:bg-red-50"
                            onClick={() => setTerminateFor({ id: adv.id, name: adv.name })}>Terminate</Button>
                        ) : null}
                        <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" title="Edit name, contact and notes"
                          onClick={() => setEditAdvertiserFor({ a: adv })}><Pencil className="h-2.5 w-2.5" /> Edit</Button>
                        <Button size="sm" variant="outline" className="h-6 border-red-200 px-2 text-[10px] text-red-600 hover:bg-red-50"
                          disabled={adv.campaigns.length > 0}
                          title={adv.campaigns.length ? `Delete the ${adv.campaigns.length} campaign(s) first` : "Delete this advertiser"}
                          onClick={() => setDeleteFor({ kind: "advertiser", id: adv.id, name: adv.name, context: adv.campaigns.length ? `${adv.campaigns.length} campaign(s) attached — delete them first` : "no campaigns attached" })}>
                          <Trash2 className="h-2.5 w-2.5" /> Delete
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </div>
                <div className="mt-3 space-y-2">
                  {adv.campaigns.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No campaigns yet.</p>
                  ) : adv.campaigns.map((c) => {
                    const util = c.budgetNaira ? Math.min(100, Math.round((c.spendNaira / c.budgetNaira) * 100)) : null;
                    return (
                      <div key={c.id} className="rounded-lg border p-3">
                        <div className="flex items-center justify-between">
                          <p className="text-sm font-medium text-slate-800">{c.name}</p>
                          <StatusBadge status={c.status} />
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {c.startsAt ? `${fmtDate(c.startsAt)} → ${fmtDate(c.endsAt)}` : "unscheduled"}
                          {" · "}{c.pricingModel === "CPC" ? `CPC ${naira(c.cpcNaira ?? 0, true)}/click` : `CPM ${naira(c.cpmNaira ?? 0, true)}/1000 impr`}
                        </p>
                        <div className="mt-1.5 flex items-center gap-2 text-xs">
                          <Wallet className="h-3 w-3 text-slate-400" />
                          <span className="text-slate-600">spend {naira(c.spendNaira, true)}{c.budgetNaira ? ` of ${naira(c.budgetNaira, false)}` : " (no cap)"}</span>
                          {c.budgetRemainingNaira !== null && !util ? <span className="text-emerald-700">{naira(c.budgetRemainingNaira, false)} left</span> : null}
                          {util !== null ? <span className={util >= 100 ? "font-medium text-red-600" : "text-slate-500"}>{util >= 100 ? "exhausted" : `${util}% used`}</span> : null}
                        </div>
                        {util !== null ? (
                          <div className="mt-1 h-1 w-full overflow-hidden rounded bg-slate-100" role="progressbar" aria-valuenow={util} aria-valuemin={0} aria-valuemax={100}>
                            <div className={`h-full ${util >= 100 ? "bg-red-500" : util >= 80 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${util}%` }} />
                          </div>
                        ) : null}
                        {(c.targeting.customerTypes?.length || c.targeting.productCategories?.length) ? (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {(c.targeting.customerTypes ?? []).map((t) => <Badge key={`t-${t}`} variant="outline" className="bg-sky-50 text-[10px]">{t}</Badge>)}
                            {(c.targeting.productCategories ?? []).map((t) => <Badge key={`c-${t}`} variant="outline" className="bg-violet-50 text-[10px]">{t}</Badge>)}
                          </div>
                        ) : null}
                        <p className="mt-1 text-[10px] text-muted-foreground">
                          created by {c.createdBy === "system" ? "seed" : c.createdBy.slice(0, 8) + "…"}
                          {c.approvedBy ? <> · approved by {c.approvedBy.slice(0, 8)}…{c.approvedAt ? ` · ${fmtDate(c.approvedAt)}` : ""}</> : " — approvals need a second reviewer (four-eyes)"}
                        </p>
                        <div className="mt-1.5 space-y-1">
                          {c.placements.length === 0 ? (
                            <p className="text-[10px] text-muted-foreground">No placements yet — add the creative, then approve it.</p>
                          ) : c.placements.map((p) => {
                            const ownCreative = p.createdBy !== "system" && p.createdBy === me.id;
                            const placementEditable = ["PENDING_APPROVAL", "APPROVED", "PAUSED"].includes(c.status);
                            return (
                              <div key={p.id} className="rounded border bg-slate-50 px-2 py-1.5">
                                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                                  <StatusBadge status={p.status} />
                                  <span className="font-medium text-slate-700">{p.name}</span>
                                  <span className="text-muted-foreground">{p.surface.replace(/_/g, " ")} · {p.impressions.toLocaleString()} impr · {p.ctr}% CTR</span>
                                  <button className="ml-auto inline-flex items-center gap-0.5 text-muted-foreground hover:text-slate-700"
                                    title={`Serve pixel: /api/ads/${p.id} — click to copy`}
                                    onClick={() => { navigator.clipboard?.writeText(`${window.location.origin}/api/ads/${p.id}`); toast.success("Serve pixel URL copied"); }}>
                                    <Copy className="h-2.5 w-2.5" />
                                  </button>
                                </div>
                                {p.creativeTitle || p.creativeBody ? (
                                  <p className="mt-0.5 text-[10px] text-slate-500">“{[p.creativeTitle, p.creativeBody].filter(Boolean).join(" — ")}”</p>
                                ) : (
                                  <p className="mt-0.5 text-[10px] text-amber-700">no creative text — cannot be approved (would serve nothing)</p>
                                )}
                                {canWrite ? (
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {p.status === "PENDING_APPROVAL" ? (
                                      ownCreative ? (
                                        <span className="text-[10px] text-muted-foreground">your creative — a second reviewer must approve it</span>
                                      ) : (
                                        <>
                                          <Button size="sm" variant="outline" className="h-6 border-emerald-200 px-2 text-[10px] text-emerald-700 hover:bg-emerald-50" onClick={() => setPlacementStatus(p.id, "ACTIVE")}>Approve</Button>
                                          <Button size="sm" variant="outline" className="h-6 border-red-200 px-2 text-[10px] text-red-600 hover:bg-red-50" onClick={() => setPlacementStatus(p.id, "REJECTED")}>Reject</Button>
                                        </>
                                      )
                                    ) : null}
                                    {p.status === "ACTIVE" ? (
                                      <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => setPlacementStatus(p.id, "PAUSED")}>Pause</Button>
                                    ) : null}
                                    {p.status === "PAUSED" ? (
                                      <Button size="sm" variant="outline" className="h-6 border-emerald-200 px-2 text-[10px] text-emerald-700 hover:bg-emerald-50" onClick={() => setPlacementStatus(p.id, "ACTIVE")}>Resume</Button>
                                    ) : null}
                                    <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]"
                                      disabled={!placementEditable}
                                      title={placementEditable ? "Edit placement creative and settings" : `Pause the campaign before editing (current campaign status: ${c.status})`}
                                      onClick={() => setEditFor({ p, campaignName: c.name })}>Edit</Button>
                                    <Button size="sm" variant="outline" className="h-6 border-red-200 px-2 text-[10px] text-red-600 hover:bg-red-50"
                                      disabled={c.status === "LIVE" || p.impressions > 0 || p.clicks > 0}
                                      title={c.status === "LIVE" ? "Pause the campaign before deleting a placement" : p.impressions || p.clicks ? "Serving history is retained for billing — pause or reject this placement instead" : "Delete this placement"}
                                      onClick={() => setDeleteFor({ kind: "placement", id: p.id, name: p.name, context: (p.impressions || p.clicks) ? `${p.impressions} impr / ${p.clicks} clicks of history — billing records must be retained` : "no serving history" })}>
                                      <Trash2 className="h-2.5 w-2.5" /> Delete
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                        {canWrite ? (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {(() => {
                              const ownSubmission = c.createdBy !== "system" && c.createdBy === me.id;
                              const fourEyesHint = (
                                <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-800">
                                  your submission — a second reviewer (e.g. MARKETING_MANAGER) must approve this step
                                </span>
                              );
                              return (
                                <>
                                  {c.status === "PENDING_APPROVAL" ? (
                                    ownSubmission ? fourEyesHint : (
                                      <>
                                        <Button size="sm" variant="outline" className="h-7 border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => setStatus(c.id, "APPROVED")}>Approve</Button>
                                        <Button size="sm" variant="outline" className="h-7 border-red-200 text-red-600 hover:bg-red-50" onClick={() => setRejectFor({ id: c.id, name: c.name })}>Reject</Button>
                                      </>
                                    )
                                  ) : null}
                                  {c.status === "APPROVED" ? (
                                    ownSubmission ? fourEyesHint : (
                                      <Button size="sm" variant="outline" className="h-7 border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => setStatus(c.id, "LIVE")}>Go live</Button>
                                    )
                                  ) : null}
                                  {c.status === "LIVE" ? (
                                    <>
                                      <Button size="sm" variant="outline" className="h-7" onClick={() => setStatus(c.id, "PAUSED")}>Pause</Button>
                                      <Button size="sm" variant="outline" className="h-7 border-red-200 text-red-600 hover:bg-red-50" onClick={() => setEndFor({ id: c.id, name: c.name })}>End</Button>
                                    </>
                                  ) : null}
                                  {c.status === "PAUSED" ? (
                                    ownSubmission ? fourEyesHint : (
                                      <>
                                        <Button size="sm" variant="outline" className="h-7 border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => setStatus(c.id, "LIVE")}>Resume</Button>
                                        <Button size="sm" variant="outline" className="h-7 border-red-200 text-red-600 hover:bg-red-50" onClick={() => setEndFor({ id: c.id, name: c.name })}>End</Button>
                                      </>
                                    )
                                  ) : null}
                                  <Button size="sm" variant="outline" className="h-7 px-2"
                                    disabled={!["PENDING_APPROVAL", "APPROVED", "PAUSED", "REJECTED"].includes(c.status)}
                                    title={c.status === "LIVE" ? "Pause the campaign before editing" : c.status === "ENDED" ? "Ended campaigns are closed and cannot be edited" : c.status === "PAUSED" ? "Edit — material changes send it back to PENDING_APPROVAL" : "Edit campaign"}
                                    onClick={() => setEditCampaignFor({ c, advertiserName: adv.name })}><Pencil className="h-3 w-3" /> Edit</Button>
                                  <Button size="sm" variant="outline" className="h-7 border-red-200 px-2 text-red-600 hover:bg-red-50"
                                    disabled={c.status === "LIVE" || c.placements.length > 0}
                                    title={c.status === "LIVE" ? "Pause the campaign before deleting it" : c.placements.length ? "Delete all placements first; placements with serving history must be retained" : "Delete this campaign"}
                                    onClick={() => setDeleteFor({ kind: "campaign", id: c.id, name: c.name, context: c.status === "LIVE" ? "LIVE — pause it first" : c.placements.length ? `${c.placements.length} placement(s) attached — delete them first; serving history cannot be deleted` : "no placements attached" })}>
                                    <Trash2 className="h-3 w-3" /> Delete
                                  </Button>
                                </>
                              );
                            })()}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <AdCreateDialog
        key={editFor ? `edit-${editFor.p.id}` : editAdvertiserFor ? `edit-adv-${editAdvertiserFor.a.id}` : editCampaignFor ? `edit-camp-${editCampaignFor.c.id}` : createOpen ?? "none"}
        mode={editFor ? "edit-placement" : editAdvertiserFor ? "edit-advertiser" : editCampaignFor ? "edit-campaign" : createOpen}
        editPlacement={editFor ?? undefined}
        editAdvertiser={editAdvertiserFor ?? undefined}
        editCampaign={editCampaignFor ?? undefined}
        onClose={() => { setCreateOpen(null); setEditFor(null); setEditAdvertiserFor(null); setEditCampaignFor(null); }}
        onDone={() => { setCreateOpen(null); setEditFor(null); setEditAdvertiserFor(null); setEditCampaignFor(null); load(); }}
        advertisers={data?.advertisers ?? []}
      />

      {/* Campaign rejection (FR-ADV-003) — confirm first; the advertiser is notified */}
      <ConfirmActionDialog
        open={!!rejectFor}
        onOpenChange={(v) => { if (!v) setRejectFor(null); }}
        title="Reject campaign?"
        body={rejectFor ? `"${rejectFor.name}" will be marked REJECTED and will not serve. The advertiser is notified of the rejection.` : ""}
        confirmLabel="Reject campaign"
        destructive
        onConfirm={() => { if (rejectFor) { setStatus(rejectFor.id, "REJECTED"); setRejectFor(null); } }}
      />
      <ConfirmActionDialog
        open={!!endFor}
        onOpenChange={(v) => { if (!v) setEndFor(null); }}
        title="End campaign?"
        body={endFor ? `"${endFor.name}" will be marked ENDED and stops serving immediately. This cannot be undone.` : ""}
        confirmLabel="End campaign"
        destructive
        onConfirm={() => { if (endFor) { setStatus(endFor.id, "ENDED"); setEndFor(null); } }}
      />
      {/* Advertiser termination — destructive + audited; the serving gates stop
          all of the advertiser's campaigns the moment the status flips. */}
      <ConfirmActionDialog
        open={!!terminateFor}
        onOpenChange={(v) => { if (!v) setTerminateFor(null); }}
        title="Terminate advertiser?"
        body={terminateFor ? `"${terminateFor.name}" will be TERMINATED and every campaign of theirs stops serving. This cannot be undone.` : ""}
        confirmLabel="Terminate advertiser"
        destructive
        onConfirm={() => { if (terminateFor) { setAdvertiserStatus(terminateFor.id, "TERMINATED"); setTerminateFor(null); } }}
      />
      {/* Delete confirmations — the API re-checks every dependency at execution
          time, so even a stale confirm can never orphan campaigns/placements or
          destroy serving history (FR-ADV-004 billing trail derives spend from
          the impression/click counters). */}
      <ConfirmActionDialog
        open={!!deleteFor}
        onOpenChange={(v) => { if (!v) setDeleteFor(null); }}
        title={deleteFor ? `Delete ${deleteFor.kind} "${deleteFor.name}"?` : ""}
        body={deleteFor
          ? `This permanently removes the ${deleteFor.kind} after confirmation.${deleteFor.context ? ` Note: ${deleteFor.context}.` : " This cannot be undone."}`
          : ""}
        confirmLabel={deleteFor ? `Delete ${deleteFor.kind}` : "Delete"}
        destructive
        onConfirm={() => { if (deleteFor) { deleteEntity(deleteFor); setDeleteFor(null); } }}
      />
    </div>
  );
}

/** AdSlot preview — renders the creative exactly as its SELECTED surface renders
 *  it live, fed straight from the upload control's state, so the operator sees
 *  the platform-hosted banner in the real slot shape BEFORE the campaign spends.
 *  Surface replicas carried 1:1 from the real renderers: CUSTOMER_APP = the
 *  /portal sponsored card (portal AdSlot), CAPTIVE_PORTAL = the /hotspot
 *  slider slide, SMS_FOOTER = the sponsored SMS tail. Same honesty rules as
 *  the serve path: no creative text → nothing would render (amber note here);
 *  an image path that publicHttpUrlOrNull would strip (anything but
 *  /uploads/ads/<file> or plain http(s)) is flagged here instead of failing
 *  silently at serve time. Title fallback matches serve: placement name. */
function AdSlotPreview({ surface, name, creativeTitle, creativeBody, creativeImageUrl, targetUrl }: { surface: string; name: string; creativeTitle: string; creativeBody: string; creativeImageUrl: string; targetUrl: string }) {
  const hasText = Boolean(creativeTitle.trim() || creativeBody.trim());
  const imgPath = creativeImageUrl.trim();
  const imgOk = !imgPath || /^\/uploads\/ads\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|webp)$/i.test(imgPath);
  const title = creativeTitle.trim() || name;
  const body = creativeBody.trim();
  if (!hasText) {
    return (
      <p className="rounded bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">Will not serve yet — a placement with no creative text is blocked by the honesty gate (a walk-in would see only an internal label).</p>
    );
  }
  const imgWarn = imgPath && !imgOk ? (
    <p className="rounded bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">Legacy external or unsupported image paths are blocked at serve time — re-upload the banner using the platform upload control.</p>
  ) : null;
  if (surface === "CAPTIVE_PORTAL") {
    return (
      <>
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="relative">
            {imgPath && imgOk ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={imgPath} alt={title} className="aspect-video w-full object-cover" />
            ) : (
              <div className="flex h-32 items-center justify-center bg-gradient-to-br from-sky-100 to-cyan-100 sm:h-36">
                <Megaphone className="h-10 w-10 text-sky-400" />
              </div>
            )}
            <Badge variant="outline" className="absolute left-3 top-3 z-10 border-white/40 bg-black/40 text-[10px] uppercase tracking-wide text-white backdrop-blur">Sponsored</Badge>
          </div>
          <div className="border-t border-slate-100 px-3 py-2">
            <p className="text-sm font-semibold text-slate-800">{title}</p>
            {body ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{body}</p> : null}
          </div>
        </div>
        {imgWarn}
      </>
    );
  }
  if (surface === "SMS_FOOTER") {
    const tail = [creativeTitle.trim(), creativeBody.trim()].filter(Boolean).join(" — ").slice(0, 90);
    return (
      <>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-600">Heedfx: Your data plan renews tomorrow — dial *323# to manage it. <span className="font-medium text-slate-800">Sponsored: {tail}</span></p>
        </div>
        <p className="text-[10px] text-muted-foreground">Footer tail is capped at 90 characters (~1 extra SMS segment) at dispatch.</p>
        {imgWarn}
      </>
    );
  }
  // CUSTOMER_APP — the /portal AdSlot sponsored card.
  return (
    <>
      <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-4">
        <div className="flex items-center justify-between">
          <Badge variant="outline" className="bg-white text-[10px] uppercase tracking-wide text-slate-500">Sponsored</Badge>
        </div>
        <div className="mt-2 flex items-start gap-3">
          {imgPath && imgOk ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={imgPath} alt="" referrerPolicy="no-referrer" className="h-14 w-24 shrink-0 rounded object-cover" />
          ) : null}
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-800">{title}</p>
            {body ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{body}</p> : null}
          </div>
        </div>
        {targetUrl.trim() ? (
          <p className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-700 underline-offset-2">Learn more <Megaphone className="h-3 w-3" /></p>
        ) : null}
      </div>
      {imgWarn}
    </>
  );
}

/** Advertiser/campaign/placement creation + editing — pricing, dates,
 *  targeting, creatives. Edit modes (edit-advertiser / edit-campaign /
 *  edit-placement) pre-fill from the selected row and only send changed
 *  fields, so a no-op save can't invalidate a prior approval. */
function AdCreateDialog({ mode, onClose, onDone, advertisers, editPlacement, editAdvertiser, editCampaign }: { mode: null | "advertiser" | "campaign" | "placement" | "edit-placement" | "edit-advertiser" | "edit-campaign"; onClose: () => void; onDone: () => void; advertisers: Data["advertisers"]; editPlacement?: EditPlacementPayload; editAdvertiser?: EditAdvertiserPayload; editCampaign?: EditCampaignPayload }) {
  const ep = mode === "edit-placement" ? editPlacement?.p : undefined;
  const ea = mode === "edit-advertiser" ? editAdvertiser?.a : undefined;
  const ec = mode === "edit-campaign" ? editCampaign?.c : undefined;
  const [name, setName] = useState(ep?.name ?? ea?.name ?? ec?.name ?? "");
  const [email, setEmail] = useState(ea?.contactEmail ?? "");
  const [advNotes, setAdvNotes] = useState(ea?.notes ?? "");
  const [advertiserId, setAdvertiserId] = useState("");
  const [campaignId, setCampaignId] = useState("");
  const [surface, setSurface] = useState(ep?.surface ?? "CAPTIVE_PORTAL");
  const [targetUrl, setTargetUrl] = useState(ep?.targetUrl ?? "");
  const [budget, setBudget] = useState(ec?.budgetNaira != null ? String(ec.budgetNaira) : "");
  const [pricingModel, setPricingModel] = useState(ec?.pricingModel ?? "CPM");
  const [rate, setRate] = useState(ec ? String((ec.pricingModel === "CPC" ? ec.cpcNaira : ec.cpmNaira) ?? "") : "");
  const [startsAt, setStartsAt] = useState(ec?.startsAt ? ec.startsAt.slice(0, 10) : "");
  const [endsAt, setEndsAt] = useState(ec?.endsAt ? ec.endsAt.slice(0, 10) : "");
  const [customerTypes, setCustomerTypes] = useState<string[]>(ec?.targeting.customerTypes ?? []);
  const [productCategories, setProductCategories] = useState<string[]>(ec?.targeting.productCategories ?? []);
  const [creativeTitle, setCreativeTitle] = useState(ep?.creativeTitle ?? "");
  const [creativeBody, setCreativeBody] = useState(ep?.creativeBody ?? "");
  const [creativeImageUrl, setCreativeImageUrl] = useState(ep?.creativeImageUrl ?? "");
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // Upload rail: the creative rule is "uploaded, not external" — banner images
  // are stored on the platform (public/uploads/ads/) and the placement carries
  // the returned same-origin path, never a third-party URL.
  const uploadCreative = async (f: File | null) => {
    if (!f) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", f);
      const res = await fetch("/api/ads/upload", { method: "POST", body: fd });
      const data = await res.json().catch(() => null);
      const url = data?.data?.url as string | undefined;
      if (!res.ok || !url) throw new Error((data?.error?.message as string) ?? (data?.message as string) ?? "Banner upload failed");
      setCreativeImageUrl(url);
      toast.success("Banner uploaded to the platform — image path attached");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  };
  const [weight, setWeight] = useState(String(ep?.weight ?? 1));
  const [busy, setBusy] = useState(false);

  const campaigns = advertisers.flatMap((a) => a.campaigns.map((c) => ({ id: c.id, label: `${a.name} / ${c.name}` })));
  const open = mode !== null;
  const campaignRateInvalid = (mode === "campaign" || mode === "edit-campaign")
    && (!rate.trim() || !Number.isFinite(Number(rate)) || Number(rate) <= 0);
  const pricingLocked = mode === "edit-campaign"
    && Boolean(ec?.placements.some((placement) => placement.impressions > 0 || placement.clicks > 0));
  const toggle = (list: string[], setList: (v: string[]) => void, v: string) =>
    setList(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const submit = async () => {
    setBusy(true);
    try {
      if (mode === "advertiser") {
        await post("/api/advertising", { action: "CREATE_ADVERTISER", name, contactEmail: email || undefined });
        toast.success(`Advertiser ${name} created (PROSPECT — activate before campaigns)`);
      } else if (mode === "campaign") {
        await post("/api/advertising", {
          action: "CREATE_CAMPAIGN", advertiserId, name,
          budgetNaira: budget ? Number(budget) : undefined,
          pricingModel, [pricingModel === "CPC" ? "cpcNaira" : "cpmNaira"]: rate ? Number(rate) : undefined,
          startsAt: startsAt || undefined, endsAt: endsAt || undefined,
          targeting: { customerTypes, productCategories },
        });
        toast.success(`Campaign ${name} created — PENDING_APPROVAL; a second reviewer must approve (four-eyes)`);
      } else if (mode === "placement") {
        const res = await post<{ serveUrl: string; clickUrl: string | null }>("/api/advertising", {
          action: "CREATE_PLACEMENT", campaignId, name, surface,
          targetUrl: targetUrl || undefined,
          creativeTitle: creativeTitle || undefined, creativeBody: creativeBody || undefined,
          creativeImageUrl: creativeImageUrl || undefined, weight: weight ? Number(weight) : undefined,
        });
        toast.success(`Placement created — PENDING_APPROVAL; a second reviewer must approve before it serves`);
        navigator.clipboard?.writeText(`${window.location.origin}${res.serveUrl}`).catch(() => { });
      } else if (mode === "edit-advertiser" && ea) {
        // Only changed fields travel — the API updates exactly what moved.
        const payload: Record<string, unknown> = { action: "UPDATE_ADVERTISER", advertiserId: ea.id };
        if (name !== ea.name) payload.name = name;
        if ((email || null) !== (ea.contactEmail ?? null)) payload.contactEmail = email || null;
        if ((advNotes || null) !== (ea.notes ?? null)) payload.notes = advNotes || null;
        if (Object.keys(payload).length === 2) { toast.error("No changes to save"); return; }
        await post("/api/advertising", payload);
        toast.success("Advertiser updated");
      } else if (mode === "edit-campaign" && ec) {
        // Only changed fields travel — any serving parameter (name, budget,
        // window, pricing, targeting) that moves sends an APPROVED/PAUSED
        // campaign back to PENDING_APPROVAL on the API (four-eyes re-review).
        const payload: Record<string, unknown> = { action: "UPDATE_CAMPAIGN", campaignId: ec.id };
        if (name !== ec.name) payload.name = name;
        if ((budget ? Number(budget) : null) !== (ec.budgetNaira ?? null)) payload.budgetNaira = budget ? Number(budget) : null;
        if (pricingModel !== ec.pricingModel) payload.pricingModel = pricingModel;
        const existingRate = ec.pricingModel === "CPC" ? ec.cpcNaira : ec.cpmNaira;
        // Switching CPM ↔ CPC must submit the rate for the NEW model even
        // when the numeric value happens to equal the old model's rate.
        if (pricingModel !== ec.pricingModel || (rate ? Number(rate) : null) !== (existingRate ?? null)) {
          payload[pricingModel === "CPC" ? "cpcNaira" : "cpmNaira"] = rate ? Number(rate) : null;
        }
        if (pricingModel !== ec.pricingModel) {
          payload[pricingModel === "CPC" ? "cpmNaira" : "cpcNaira"] = null;
        }
        if ((startsAt || null) !== (ec.startsAt ? ec.startsAt.slice(0, 10) : null)) payload.startsAt = startsAt || null;
        if ((endsAt || null) !== (ec.endsAt ? ec.endsAt.slice(0, 10) : null)) payload.endsAt = endsAt || null;
        if (JSON.stringify([customerTypes, productCategories]) !== JSON.stringify([ec.targeting.customerTypes ?? [], ec.targeting.productCategories ?? []])) payload.targeting = { customerTypes, productCategories };
        if (Object.keys(payload).length === 2) { toast.error("No changes to save"); return; }
        const res = await post<{ reReview?: boolean }>("/api/advertising", payload);
        toast.success(res.reReview ? "Campaign updated — back to PENDING_APPROVAL for review" : "Campaign updated");
      } else if (mode === "edit-placement" && ep) {
        // Only send changed fields — an unchanged content field must not
        // trigger the re-review reset on the API.
        const payload: Record<string, unknown> = { action: "UPDATE_PLACEMENT", placementId: ep.id };
        if (name !== (ep.name ?? "")) payload.name = name;
        if (surface !== ep.surface) payload.surface = surface;
        if ((creativeTitle || null) !== (ep.creativeTitle ?? null)) payload.creativeTitle = creativeTitle || null;
        if ((creativeBody || null) !== (ep.creativeBody ?? null)) payload.creativeBody = creativeBody || null;
        if ((creativeImageUrl || null) !== (ep.creativeImageUrl ?? null)) payload.creativeImageUrl = creativeImageUrl || null;
        if ((targetUrl || null) !== (ep.targetUrl ?? null)) payload.targetUrl = targetUrl || null;
        if (Number(weight) !== (ep.weight ?? 1)) payload.weight = Number(weight);
        if (Object.keys(payload).length === 2) {
          toast.error("No changes to save");
          return;
        }
        const res = await post<{ reReview?: boolean }>("/api/advertising", payload);
        toast.success(res.reReview
          ? "Placement updated — creative returned to PENDING_APPROVAL; a second reviewer must approve it again"
          : "Placement details updated");
      }
      onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !busy && !uploading) onClose(); }}>
      <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{mode === "advertiser" ? "New advertiser" : mode === "edit-advertiser" ? "Edit advertiser" : mode === "campaign" ? "New campaign (PENDING_APPROVAL)" : mode === "edit-campaign" ? `Edit campaign — ${editCampaign?.advertiserName ?? ""}` : mode === "edit-placement" ? `Edit placement — ${editPlacement?.campaignName ?? ""}` : "New placement with creatives + tracking"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {mode === "advertiser" || mode === "edit-advertiser" ? (
            <>
              <div><Label>Name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
              <div><Label>Contact email</Label><Input value={email} onChange={(e) => setEmail(e.target.value)} /></div>
              {mode === "edit-advertiser" ? (
                <div><Label>Notes (internal)</Label><Input value={advNotes} onChange={(e) => setAdvNotes(e.target.value)} placeholder="context for the next reviewer" /></div>
              ) : null}
            </>
          ) : null}
          {mode === "campaign" || mode === "edit-campaign" ? (
            <>
              {mode === "edit-campaign" ? (
                <p className="rounded bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">Review guard: changes to an APPROVED/PAUSED campaign revoke its approval; editing a REJECTED campaign resubmits it. Both return to PENDING_APPROVAL and require a second reviewer before going live.</p>
              ) : null}
              {mode === "campaign" ? (
                <div><Label>Advertiser (must be ACTIVE)</Label>
                  <Select value={advertiserId} onValueChange={setAdvertiserId}>
                    <SelectTrigger><SelectValue placeholder="Select advertiser" /></SelectTrigger>
                    <SelectContent>{advertisers.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}{a.status !== "ACTIVE" ? ` (${a.status})` : ""}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              ) : null}
              <div><Label>Campaign name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
              <div className="grid grid-cols-3 gap-2">
                <div><Label>Pricing</Label>
                  <Select value={pricingModel} onValueChange={setPricingModel} disabled={pricingLocked}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="CPM">CPM / 1000 impr</SelectItem>
                      <SelectItem value="CPC">CPC / click</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div><Label>{pricingModel === "CPC" ? "Rate ₦/click" : "Rate ₦/1000"}</Label><Input type="number" step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} placeholder={pricingModel === "CPC" ? "3.00" : "25.00"} disabled={pricingLocked} /></div>
                <div><Label>Budget ₦ (cap)</Label><Input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} /></div>
              </div>
              {pricingLocked ? (
                <p className="text-xs text-amber-700">Pricing model and rate are locked after the first impression or click to preserve historical billing. Create a new campaign to use different pricing.</p>
              ) : null}
              <div className="grid grid-cols-2 gap-2">
                <div><Label>Starts (effective window)</Label><Input type="date" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></div>
                <div><Label>Ends</Label><Input type="date" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></div>
              </div>
              <div>
                <Label>Target customer types (empty = all)</Label>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {CUSTOMER_TYPES.map((t) => (
                    <Badge key={t} variant="outline" role="checkbox" aria-checked={customerTypes.includes(t)}
                      className={`cursor-pointer text-[10px] ${customerTypes.includes(t) ? "bg-sky-100 border-sky-300" : "bg-slate-50"}`}
                      onClick={() => toggle(customerTypes, setCustomerTypes, t)}>{t}</Badge>
                  ))}
                </div>
              </div>
              <div>
                <Label>Target plan categories (empty = all)</Label>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {PRODUCT_CATEGORIES.map((t) => (
                    <Badge key={t} variant="outline" role="checkbox" aria-checked={productCategories.includes(t)}
                      className={`cursor-pointer text-[10px] ${productCategories.includes(t) ? "bg-violet-100 border-violet-300" : "bg-slate-50"}`}
                      onClick={() => toggle(productCategories, setProductCategories, t)}>{t}</Badge>
                  ))}
                </div>
              </div>
              <p className="rounded bg-slate-50 px-2.5 py-1.5 text-[11px] text-muted-foreground">Serving is gated by the effective window and budget; spend accrues pro-rata for CPM and per click for CPC. A campaign outside its window or past its budget stops serving automatically.</p>
            </>
          ) : null}
          {mode === "placement" || mode === "edit-placement" ? (
            <>
              {mode === "edit-placement" ? (
                <p className="rounded bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">Review guard: any change to the surface, creative text, image or target URL sends this placement back to PENDING_APPROVAL — a second reviewer must re-approve before it serves again.</p>
              ) : (
                <div><Label>Campaign</Label>
                  <Select value={campaignId} onValueChange={setCampaignId}>
                    <SelectTrigger><SelectValue placeholder="Select campaign" /></SelectTrigger>
                    <SelectContent>{campaigns.map((c) => <SelectItem key={c.id} value={c.id}>{c.label}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              <div><Label>Placement name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
              <div className="grid grid-cols-2 gap-2">
                <div><Label>Surface</Label>
                  <Select value={surface} onValueChange={setSurface}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="CAPTIVE_PORTAL">Captive portal</SelectItem>
                      <SelectItem value="CUSTOMER_APP">Customer app (consent-gated)</SelectItem>
                      <SelectItem value="SMS_FOOTER">SMS footer</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div><Label>Rotation weight 1..100</Label><Input type="number" value={weight} onChange={(e) => setWeight(e.target.value)} /></div>
              </div>
              <div><Label>Creative title</Label><Input value={creativeTitle} onChange={(e) => setCreativeTitle(e.target.value)} maxLength={120} placeholder="Double your weekend speed" /></div>
              <div><Label>Creative body</Label><Input value={creativeBody} onChange={(e) => setCreativeBody(e.target.value)} maxLength={280} placeholder="Upgrade today and stream without limits." /></div>
              <div className="space-y-1.5">
                <Label>Creative banner image (platform-uploaded)</Label>
                <div className="flex items-center gap-2">
                  <Input value={creativeImageUrl} readOnly placeholder="Upload a PNG, JPEG or WebP banner" className="flex-1 font-mono text-xs" aria-label="Uploaded banner path" />
                  <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { void uploadCreative(e.target.files?.[0] ?? null); e.target.value = ""; }} />
                  <Button type="button" size="sm" variant="outline" disabled={uploading} onClick={() => fileRef.current?.click()}>
                    {uploading ? "Uploading…" : "Upload"}
                  </Button>
                </div>
                <p className="text-[11px] text-muted-foreground">PNG / JPEG / WebP up to 2 MB — stored on the platform, never an external URL.</p>
                {creativeImageUrl ? (
                  <div className="flex items-center gap-2">
                    <img src={creativeImageUrl} alt="Creative banner preview" className="h-20 max-w-[70%] rounded-md border object-cover" />
                    <Button type="button" size="sm" variant="outline" onClick={() => setCreativeImageUrl("")}>Remove banner</Button>
                  </div>
                ) : null}
              </div>
              <div><Label>Click target URL (enables the click tracker)</Label><Input value={targetUrl} onChange={(e) => setTargetUrl(e.target.value)} placeholder="https://advertiser.example/offer" /></div>
              <div className="space-y-1.5">
                <Label>Portal AdSlot preview — the creative as its surface renders it</Label>
                <AdSlotPreview surface={surface} name={name} creativeTitle={creativeTitle} creativeBody={creativeBody} creativeImageUrl={creativeImageUrl} targetUrl={targetUrl} />
                <p className="text-[11px] text-muted-foreground">Live replica of the serving slot — updates as you upload the banner or edit the creative; the real impression/click trackers only run after approval.</p>
              </div>
              <p className="rounded bg-slate-50 px-2.5 py-1.5 text-[11px] text-muted-foreground">{mode === "edit-placement" ? "Unchanged fields are left untouched; the serve pixel stays /api/ads/<id>." : "New placements start as PENDING_APPROVAL and serve only after a second reviewer approves them. The serve pixel GET /api/ads/<id> counts impressions; GET /api/ads/<id>/click redirects and counts clicks. Both are rate-limited, window/budget-gated, and record anonymised viewer hashes only. URLs are re-checked against the public-host guard at dispatch time."}</p>
            </>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy || uploading} onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || uploading || !name.trim() || campaignRateInvalid || (mode === "campaign" && !advertiserId) || (mode === "placement" && !campaignId)} onClick={submit}>
            {busy ? "Saving..." : mode === "edit-placement" || mode === "edit-advertiser" || mode === "edit-campaign" ? "Save changes" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
