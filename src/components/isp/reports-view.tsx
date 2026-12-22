"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { naira } from "@/lib/format";
import { Spinner, EmptyState, StatCard, SectionTitle, StatusBadge, ErrorNote } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  BarChart, Bar, LineChart, Line, PieChart, Pie, Cell, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend,
} from "recharts";
import { TrendingUp, Users, Wallet, Package, Download, Trophy, Megaphone, Landmark, RefreshCcw } from "lucide-react";
import { toast } from "sonner";

type Data = {
  usageByProduct: { product: string; code?: string; category?: string; usedGb: number; downGb: number; upGb: number; promoGb: number; retailNaira: number }[];
  customersByArea: { area: string; customers: number }[];
  revenueByTypeMonth: { type: string; naira: number }[];
  fundingByMonth: { month: string; naira: number }[];
  agentMargins: { agent: string; code: string; units: number; sold: number; costNaira: number; retailNaira: number; marginNaira: number }[];
  subsByStatus: Record<string, number>;
  subsBySource: Record<string, number>;
  payByStatus: Record<string, { count: number; naira: number }>;
};

const COLORS = ["#059669", "#d97706", "#dc2626", "#64748b", "#0d9488", "#7c3aed", "#b45309"];

function exportCsv(url: string, name: string) {
  window.open(url, "_blank");
  toast.success(`${name} export opened (audited)`);
}

// --------------------------------------------------------------- Agents league (HFX-ISP-RPT-001 ch.4)
type LeagueData = {
  kpis: { agents: number; stockInHand: number; wholesalePurchasesNaira: number; unitsSold: number; grossSalesNaira: number; grossMarginNaira: number; avgSellThroughPct: number; health: { active: number; pending: number; suspended: number; terminated: number } };
  leagueTable: { agentId: string; code: string; name: string; region: string; status: string; stockInHand: number; purchasedInRange: number; soldInRange: number; grossSalesNaira: number; grossMarginNaira: number; marginPct: number; sellThroughPct: number; redemptionRatePct: number; stockAgeingRiskUnits: number; trendPct: number; commissionAccrualNaira: number; remainingLimitNaira: number }[];
  exceptions: { stuckStock: { agent: string; stockInHand: number }[]; expiryExposure: { agent: string; units: number; costAtRiskNaira: number }[]; inactiveSellers: { agent: string; status: string; stockInHand: number }[] };
  commissionAccrual: { agent: string; periodGrossMarginNaira: number; commissionAccrualNaira: number; note: string }[];
};

function AgentsLeagueSection() {
  const [d, setD] = useState<LeagueData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    api<LeagueData>("/api/reports/agents").then(setD).catch((e) => setErr(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (err) return (
    <div className="flex items-center gap-3">
      <div className="flex-1"><ErrorNote message={`Agent league report couldn't load — ${err}`} /></div>
      <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
    </div>
  );
  if (!d) return <Spinner label="Building agent league..." />;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Trophy className="h-4 w-4 text-amber-500" />
        <SectionTitle>Agent league — exact per-unit margins (report ch.4)</SectionTitle>
        <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => exportCsv("/api/reports/agents?format=csv&section=league", "League table")}>
          <Download className="h-3.5 w-3.5" /> League CSV
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Team stock in hand" value={d.kpis.stockInHand} sub={`${d.kpis.agents} agents`} />
        <StatCard label="Team gross sales" value={naira(d.kpis.grossSalesNaira, false)} sub={`${d.kpis.unitsSold} units sold`} accent="text-emerald-700" />
        <StatCard label="Team gross margin" value={naira(d.kpis.grossMarginNaira, false)} sub={`sell-through ${d.kpis.avgSellThroughPct}%`} accent="text-emerald-700" />
        <StatCard label="Wholesale purchased" value={naira(d.kpis.wholesalePurchasesNaira, false)} sub={`active ${d.kpis.health.active} · suspended ${d.kpis.health.suspended}`} />
      </div>
      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead><TableHead>Status</TableHead>
              <TableHead className="text-center">Stock</TableHead>
              <TableHead className="text-center">Purchased</TableHead><TableHead className="text-center">Sold</TableHead>
              <TableHead className="text-right">Gross sales</TableHead><TableHead className="text-right">Margin</TableHead>
              <TableHead className="text-center">Sell-thru</TableHead><TableHead className="text-center">Redemption</TableHead>
              <TableHead className="text-center">30d trend</TableHead><TableHead className="text-right">Commission accrual</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.leagueTable.map((r) => (
              <TableRow key={r.agentId}>
                <TableCell><p className="text-sm font-medium">{r.name}</p><p className="text-xs text-muted-foreground">{r.code} · {r.region}</p></TableCell>
                <TableCell><StatusBadge status={r.status} /></TableCell>
                <TableCell className="text-center text-sm tabular-nums">{r.stockInHand}{r.stockAgeingRiskUnits > 0 ? <p className="text-[10px] text-amber-600">{r.stockAgeingRiskUnits} expiring</p> : null}</TableCell>
                <TableCell className="text-center text-sm tabular-nums">{r.purchasedInRange}</TableCell>
                <TableCell className="text-center text-sm tabular-nums">{r.soldInRange}</TableCell>
                <TableCell className="text-right text-sm tabular-nums">{naira(r.grossSalesNaira, false)}</TableCell>
                <TableCell className="text-right text-sm font-semibold tabular-nums text-emerald-700">{naira(r.grossMarginNaira, false)}<p className="text-[10px] font-normal text-muted-foreground">{r.marginPct}%</p></TableCell>
                <TableCell className="text-center text-sm tabular-nums">{r.sellThroughPct}%</TableCell>
                <TableCell className="text-center text-sm tabular-nums">{r.redemptionRatePct}%</TableCell>
                <TableCell className={`text-center text-sm tabular-nums ${r.trendPct > 0 ? "text-emerald-700" : r.trendPct < 0 ? "text-red-600" : ""}`}>
                  {r.trendPct > 0 ? "▲" : r.trendPct < 0 ? "▼" : "—"} {Math.abs(r.trendPct)}%
                </TableCell>
                <TableCell className="text-right text-sm tabular-nums">{naira(r.commissionAccrualNaira, false)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card><CardContent className="p-4">
          <SectionTitle>Stuck stock (14d no sales, &gt;20 units)</SectionTitle>
          {d.exceptions.stuckStock.length === 0 ? <p className="mt-2 text-xs text-muted-foreground">None</p> : d.exceptions.stuckStock.map((x, i) => <p key={i} className="mt-1 text-xs">{x.agent} — {x.stockInHand} units unsold</p>)}
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <SectionTitle>Expiry exposure (≤30 days)</SectionTitle>
          {d.exceptions.expiryExposure.length === 0 ? <p className="mt-2 text-xs text-muted-foreground">None</p> : d.exceptions.expiryExposure.map((x, i) => <p key={i} className="mt-1 text-xs">{x.agent} — {x.units} units at risk ({naira(x.costAtRiskNaira, false)})</p>)}
          {d.exceptions.expiryExposure.length > 0 ? <Button size="sm" variant="outline" className="mt-2 h-7" onClick={() => exportCsv("/api/reports/agents?format=csv&section=expiry", "Expiry exposure")}><Download className="h-3 w-3" /> CSV</Button> : null}
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <SectionTitle>Inactive sellers holding stock</SectionTitle>
          {d.exceptions.inactiveSellers.length === 0 ? <p className="mt-2 text-xs text-muted-foreground">None</p> : d.exceptions.inactiveSellers.map((x, i) => <p key={i} className="mt-1 text-xs">{x.agent} — {x.status.toLowerCase()} with {x.stockInHand} units</p>)}
        </CardContent></Card>
      </div>
      <p className="text-[11px] text-muted-foreground">Commission accrual = commissionRate × gross margin for the period — an accrual for review, not a payable until the settlement rail is approved.</p>
    </div>
  );
}

// --------------------------------------------------------------- Marketing (ch.5)
type MarketingData = {
  kpis: { revenueNaira: number; unitsSold: number; unitsFree: number; newCustomers: number; activePromotions: number; promoAllocationsGranted: number; promoRedemptionRatePct: number; autoRenewPenetrationPct: number; churnIndicator: number };
  channelMix: { source: string; units: number; revenueNaira: number }[];
  geoMix: { area: string; units: number; revenueNaira: number }[];
  promotions: { code: string; name: string; status: string; entitlementsGranted: number; uniqueCustomers: number; redemptionRatePct: number; promoDataConsumedGb: number; estimatedForegoneRevenueNaira: number }[];
  funnel: { created: number; funded: number; firstPurchase: number; fundedConversionPct: number; purchaseConversionPct: number };
  retention: { expiringInWindow: number; renewedAfterExpiry: number; renewalRatePct: number; expiredNoRenewal: number };
  trend: { month: string; units: number; revenueNaira: number }[];
};

function MarketingReportSection() {
  const [d, setD] = useState<MarketingData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    api<MarketingData>("/api/reports/marketing").then(setD).catch((e) => setErr(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (err) return (
    <div className="flex items-center gap-3">
      <div className="flex-1"><ErrorNote message={`Marketing report couldn't load — ${err}`} /></div>
      <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
    </div>
  );
  if (!d) return <Spinner label="Building marketing report..." />;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Megaphone className="h-4 w-4 text-emerald-600" />
        <SectionTitle>Marketing demand &amp; promotions report (aggregate-only)</SectionTitle>
        <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => exportCsv("/api/reports/marketing?format=csv&section=channelMix", "Channel mix")}>
          <Download className="h-3.5 w-3.5" /> Channels CSV
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Revenue (period)" value={naira(d.kpis.revenueNaira, false)} sub={`${d.kpis.unitsSold} paid + ${d.kpis.unitsFree} free units`} accent="text-emerald-700" />
        <StatCard label="Active promotions" value={d.kpis.activePromotions} sub={`${d.kpis.promoAllocationsGranted} allocations granted`} />
        <StatCard label="Auto-renew penetration" value={`${d.kpis.autoRenewPenetrationPct}%`} sub="of active subscriptions" />
        <StatCard label="Churn indicator" value={d.kpis.churnIndicator} sub={`renewal rate ${d.retention.renewalRatePct}%`} accent={d.kpis.churnIndicator > 0 ? "text-amber-600" : "text-emerald-700"} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card><CardContent className="p-4">
          <SectionTitle>Acquisition channel attribution</SectionTitle>
          <div className="mt-2 h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={d.channelMix}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="source" tick={{ fontSize: 10 }} />
                <YAxis tick={{ fontSize: 11 }} width={44} />
                <Tooltip formatter={(v, n) => [n === "revenueNaira" ? naira(Number(v), false) : v, n]} />
                <Bar dataKey="revenueNaira" fill="#0d9488" radius={[4, 4, 0, 0]} name="Revenue" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <SectionTitle>Acquisition funnel &amp; retention</SectionTitle>
          <div className="mt-3 space-y-2 text-sm">
            <p>Accounts created: <b>{d.funnel.created}</b> → funded: <b>{d.funnel.funded}</b> ({d.funnel.fundedConversionPct}%) → first purchase: <b>{d.funnel.firstPurchase}</b> ({d.funnel.purchaseConversionPct}%)</p>
            <p className="text-xs text-muted-foreground">Retention: {d.retention.expiringInWindow} subscriptions expiring, {d.retention.renewedAfterExpiry} renewed ({d.retention.renewalRatePct}%), {d.retention.expiredNoRenewal} churned.</p>
            <p className="text-xs text-muted-foreground">Geography: {d.geoMix.slice(0, 4).map((g) => `${g.area} ${naira(g.revenueNaira, false)}`).join(" · ")}</p>
          </div>
        </CardContent></Card>
      </div>
      {d.promotions.length > 0 ? (
        <div className="rounded-xl border bg-white shadow-sm">
          <div className="border-b px-4 py-3"><SectionTitle>Promotion performance (volume metrics — never nets against revenue)</SectionTitle></div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Promotion</TableHead><TableHead>Status</TableHead>
                <TableHead className="text-center">Granted</TableHead><TableHead className="text-center">Customers</TableHead>
                <TableHead className="text-center">Redemption</TableHead><TableHead className="text-right">Consumed</TableHead>
                <TableHead className="text-right">Foregone est.</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.promotions.map((p) => (
                <TableRow key={p.code}>
                  <TableCell><p className="text-sm font-medium">{p.name}</p><p className="text-xs text-muted-foreground">{p.code}</p></TableCell>
                  <TableCell><StatusBadge status={p.status} /></TableCell>
                  <TableCell className="text-center text-sm tabular-nums">{p.entitlementsGranted}</TableCell>
                  <TableCell className="text-center text-sm tabular-nums">{p.uniqueCustomers}</TableCell>
                  <TableCell className="text-center text-sm tabular-nums">{p.redemptionRatePct}%</TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{p.promoDataConsumedGb} GB</TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{naira(p.estimatedForegoneRevenueNaira, false)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </div>
  );
}

// --------------------------------------------------------------- Finance (ch.6)
type FinanceData = {
  kpis: { walletFundingNaira: number; revenueRecognisedNaira: number; walletLiabilitiesNaira: number; paymentSuccessRatePct: number; providerSettlementNaira: number; agentWholesaleNaira: number; channelSalesRecordedNaira: number; reconciliationExceptions: number };
  revenueRecognition: { type: string; debitNaira: number; creditNaira: number; note?: string }[];
  paymentFunnel: { status: string; count: number; valueNaira: number }[];
  providerMix: { provider: string; count: number; valueNaira: number }[];
  liabilities: { totalLiabilitiesNaira: number; walletCount: number; zeroDriftProof: { walletsChecked: number; driftCount: number }; exceptions: { class: string; severity: string; detail: string }[] };
  agentWholesale: { agent: string; transferredNaira: number; units: number; sold: number; redeemed: number; unsold: number; expired: number }[];
};

function FinanceReportSection() {
  const [d, setD] = useState<FinanceData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    api<FinanceData>("/api/reports/finance").then(setD).catch((e) => setErr(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (err) return (
    <div className="flex items-center gap-3">
      <div className="flex-1"><ErrorNote message={`Finance report couldn't load — ${err}`} /></div>
      <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
    </div>
  );
  if (!d) return <Spinner label="Building finance report..." />;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Landmark className="h-4 w-4 text-emerald-600" />
        <SectionTitle>Finance revenue &amp; reconciliation report (ch.6)</SectionTitle>
        <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => exportCsv("/api/reports/finance?format=csv&section=ledger", "Ledger export")}>
          <Download className="h-3.5 w-3.5" /> Ledger CSV
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Funding (period)" value={naira(d.kpis.walletFundingNaira, false)} sub="cash in held as liability" />
        <StatCard label="Revenue recognised" value={naira(d.kpis.revenueRecognisedNaira, false)} sub="net of refunds/reversals" accent="text-emerald-700" />
        <StatCard label="Wallet liabilities" value={naira(d.kpis.walletLiabilitiesNaira, false)} sub={`${d.liabilities.walletCount} wallets`} />
        <StatCard label="Recon exceptions" value={d.kpis.reconciliationExceptions} sub={`payment success ${d.kpis.paymentSuccessRatePct}%`} accent={d.kpis.reconciliationExceptions > 0 ? "text-amber-600" : "text-emerald-700"} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card><CardContent className="p-4">
          <SectionTitle>Revenue recognition (funding is a liability, revenue is earned value)</SectionTitle>
          <Table>
            <TableHeader><TableRow><TableHead>Ledger type</TableHead><TableHead className="text-right">Debits</TableHead><TableHead className="text-right">Credits</TableHead></TableRow></TableHeader>
            <TableBody>
              {d.revenueRecognition.map((r) => (
                <TableRow key={r.type} className={r.type.startsWith("NET") ? "font-semibold" : ""}>
                  <TableCell className="text-sm">
                    {r.type}
                    {r.note ? <span className="mt-0.5 block text-[10px] font-normal leading-snug text-muted-foreground">{r.note}</span> : null}
                  </TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{r.debitNaira ? naira(r.debitNaira, false) : "—"}</TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{r.creditNaira ? naira(r.creditNaira, false) : "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <SectionTitle>Zero-drift proof (balances equal ledger replay)</SectionTitle>
          <div className="mt-2 space-y-1.5 text-sm">
            <p><b>{d.liabilities.zeroDriftProof.walletsChecked}</b> wallets recomputed from their ledger rows — <b className={d.liabilities.zeroDriftProof.driftCount ? "text-red-600" : "text-emerald-700"}>{d.liabilities.zeroDriftProof.driftCount} drift(s)</b>.</p>
            <p className="text-xs text-muted-foreground">Provider settlement mix: {d.providerMix.map((p) => `${p.provider} ${naira(p.valueNaira, false)}`).join(" · ") || "none"}.</p>
            <p className="text-xs text-muted-foreground">Agent wholesale transferred: {naira(d.kpis.agentWholesaleNaira, false)} · channel retail recorded: {naira(d.kpis.channelSalesRecordedNaira, false)} (settles off-platform in v1).</p>
          </div>
          {d.liabilities.exceptions.length > 0 ? (
            <div className="mt-3 space-y-1">
              <p className="text-xs font-semibold text-slate-700">Exception taxonomy</p>
              {d.liabilities.exceptions.map((x, i) => (
                <p key={i} className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800"><b>{x.class}</b> — {x.detail}</p>
              ))}
            </div>
          ) : (
            <p className="mt-3 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] text-emerald-800">No reconciliation exceptions — ledger and payments reconcile for the period.</p>
          )}
        </CardContent></Card>
      </div>
    </div>
  );
}

export function ReportsView({ me }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const has = (p: string) => me.permissions.includes("*") || me.permissions.includes(p);
  const showLeague = has("agents.read");
  const showMarketing = has("promotions.read");
  const showFinance = has("finance.read");

  const load = useCallback(() => {
    setLoading(true);
    api<Data>("/api/reports")
      .then((d) => { setData(d); setErr(null); })
      .catch((e) => setErr(e instanceof Error ? e.message : "Could not load reports"))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (err) return (
    <div className="space-y-3">
      <EmptyState title="Could not load reports" hint={err} />
      <div className="flex justify-center">
        <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
      </div>
    </div>
  );
  if (loading && !data) return <Spinner label="Aggregating reports..." />;
  if (!data) return <EmptyState title="No report data available" />;

  const revenue = data.revenueByTypeMonth.reduce((a, r) => a + r.naira, 0);
  const totalUsed = data.usageByProduct.reduce((a, p) => a + p.usedGb, 0);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh reports" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Reports refresh automatically every 30 seconds</span>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Usage (all subs)" value={`${totalUsed.toLocaleString()} GB`} sub="usage aggregates" accent="text-slate-900" />
        <StatCard label="Debits this month" value={naira(revenue, false)} sub="purchases + renewals" accent="text-emerald-700" />
        <StatCard label="Funding trend" value={data.fundingByMonth.length} sub="months tracked" />
        <StatCard label="Payment success" value={data.payByStatus["SUCCESSFUL"]?.count ?? 0} sub={naira(data.payByStatus["SUCCESSFUL"]?.naira ?? 0, false)} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardContent className="p-4">
            <SectionTitle><span className="inline-flex items-center gap-1.5"><Package className="h-3.5 w-3.5 text-emerald-600" /> Usage by product (GB)</span></SectionTitle>
            <div className="mt-2 h-64">
              {data.usageByProduct.length === 0 ? <EmptyState title="No usage data" /> : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.usageByProduct.slice(0, 8)}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis dataKey="product" tick={{ fontSize: 10 }} interval={0} angle={-18} textAnchor="end" height={54} />
                    <YAxis tick={{ fontSize: 11 }} width={48} />
                    <Tooltip formatter={(v) => [`${v} GB`, "Used"]} />
                    <Bar dataKey="usedGb" fill="#059669" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <SectionTitle><span className="inline-flex items-center gap-1.5"><Wallet className="h-3.5 w-3.5 text-emerald-600" /> Wallet funding trend</span></SectionTitle>
            <div className="mt-2 h-64">
              {data.fundingByMonth.length === 0 ? <EmptyState title="No funding records" /> : (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={data.fundingByMonth}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} width={64} tickFormatter={(v) => `₦${(v / 1000).toFixed(0)}k`} />
                    <Tooltip formatter={(v) => [naira(Number(v), false), "Funded"]} />
                    <Line type="monotone" dataKey="naira" stroke="#059669" strokeWidth={2} dot={{ r: 3 }} />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <SectionTitle><span className="inline-flex items-center gap-1.5"><Users className="h-3.5 w-3.5 text-emerald-600" /> Customers by area</span></SectionTitle>
            <div className="mt-2 h-64">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={data.customersByArea} dataKey="customers" nameKey="area" innerRadius={45} outerRadius={80} paddingAngle={2}>
                    {data.customersByArea.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                  </Pie>
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <SectionTitle><span className="inline-flex items-center gap-1.5"><TrendingUp className="h-3.5 w-3.5 text-emerald-600" /> Subscription funnel</span></SectionTitle>
            <div className="mt-3 space-y-2">
              {Object.entries(data.subsByStatus).map(([status, count], i) => (
                <div key={status} className="flex items-center gap-2">
                  <div className="w-36"><StatusBadge status={status} /></div>
                  <div className="h-4 flex-1 overflow-hidden rounded bg-slate-100">
                    <div className="h-full rounded" style={{ width: `${Math.max(4, (count / Math.max(...Object.values(data.subsByStatus))) * 100)}%`, backgroundColor: COLORS[i % COLORS.length] }} />
                  </div>
                  <span className="w-8 text-right text-xs tabular-nums">{count}</span>
                </div>
              ))}
              <p className="pt-1 text-[10px] text-muted-foreground">
                Sources: {Object.entries(data.subsBySource).map(([k, v]) => `${k.toLowerCase()} ${v}`).join(" · ")}
              </p>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="rounded-xl border bg-white shadow-sm">
        <div className="border-b px-4 py-3"><SectionTitle>Agent channel economics (margin report)</SectionTitle></div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead className="text-center">Units held</TableHead>
              <TableHead className="text-center">Units sold</TableHead>
              <TableHead className="text-right">Wholesale cost</TableHead>
              <TableHead className="text-right">Retail booked</TableHead>
              <TableHead className="text-right">Realised margin</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.agentMargins.map((a) => (
              <TableRow key={a.code}>
                <TableCell><p className="text-sm font-medium">{a.agent}</p><p className="text-xs text-muted-foreground">{a.code}</p></TableCell>
                <TableCell className="text-center text-sm tabular-nums">{a.units}</TableCell>
                <TableCell className="text-center text-sm tabular-nums">{a.sold}</TableCell>
                <TableCell className="text-right text-sm tabular-nums">{naira(a.costNaira, false)}</TableCell>
                <TableCell className="text-right text-sm tabular-nums">{naira(a.retailNaira, false)}</TableCell>
                <TableCell className="text-right text-sm font-semibold tabular-nums text-emerald-700">{naira(a.marginNaira, false)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {showLeague ? <AgentsLeagueSection /> : null}
      {showMarketing ? <MarketingReportSection /> : null}
      {showFinance ? <FinanceReportSection /> : null}
    </div>
  );
}
