"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { naira, fmtDateTime, daysUntil, timeAgo } from "@/lib/format";
import { StatCard, StatusBadge, Spinner, SectionTitle, EmptyState } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from "recharts";
import { ArrowUpRight, Wallet, Users, Activity, Radio, Tag, TrendingUp, AlertTriangle, RefreshCcw, CalendarClock } from "lucide-react";

type Dash = {
  role: string;
  management: { totalCustomers: number | null; activeServices: number | null; activeSubs: number | null; newCustomers30: number | null; expiringSoon: number | null; revenueMonthNaira: number | null; agentSales: { quantitySold: number | null; quantity: number | null } | null };
  finance?: {
    walletLiabilitiesNaira: number; fundedMonthNaira: number;
    payments: Record<string, { count: number; amount: number }>;
    revenueMonthNaira: number; refundsNaira: number;
    agentSales: { quantitySold: number | null; quantity: number | null };
  };
  network?: {
    activeSessions: number; nasDevices: { code: string; status: string; site: string; vendor: string; lastSeenAt: string }[];
    enforcement: Record<string, number>;
    usageTrend: { day: string; gb: number }[];
  };
  fup?: { restrictedSubscriptions: number };
  marketing?: { activePromos: number; allocations: Record<string, number> };
  recentEvents: { id: string; event: string; at: string; subscription?: string; product?: string; customer?: string; note?: string; actor?: string }[];
  recentTickets: { id: string; reference: string; subject: string; priority: string; status: string; customer?: string; at: string }[];
  expiringList: { id: string; reference: string; product: string; customer: string; expiry: string; autoRenew: boolean; priceNaira: number }[];
};

const EVENT_LABELS: Record<string, string> = {
  ACTIVATED: "activated", TO_ACTIVE: "activated", RENEWAL_SUCCESS: "renewed",
  RENEWAL_FAILED: "renewal failed", TO_EXPIRED: "expired", TO_SUSPENDED: "suspended",
  TO_SCHEDULED: "scheduled", PURCHASED: "purchased", PROMO_GRANTED: "promo granted",
  AUTO_RENEW_TOGGLED: "auto-renew toggled", ACTIVATION_FAILED: "activation failed",
  TO_CANCELLED: "cancelled", TO_PENDING_PAYMENT: "set pending payment",
};

export function DashboardView({ me, goto }: ViewProps) {
  const [dash, setDash] = useState<Dash | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api<Dash>("/api/dashboard").then(setDash).catch((e) => setErr(e.message));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (err) return (
    <div className="space-y-3">
      <EmptyState title="Could not load dashboard" hint={err} />
      <div className="flex justify-center">
        <Button variant="outline" onClick={load} aria-label="Retry"><RefreshCcw className="h-4 w-4" /> Retry</Button>
      </div>
    </div>
  );
  if (!dash) return <Spinner label="Loading dashboard..." />;

  const mods = me.modules;
  const canCustomers = me.permissions.includes("customers.read") || me.role === "SUPER_ADMIN";
  const canSubscriptions = me.permissions.includes("subscriptions.read") || me.role === "SUPER_ADMIN";
  const canAgents = me.permissions.includes("agents.read") || me.role === "SUPER_ADMIN";
  const canFup = me.permissions.includes("fup.write") || me.role === "SUPER_ADMIN";
  const showManagement = canCustomers || canSubscriptions || canAgents;
  const showFinance = dash.finance !== undefined && (me.permissions.includes("finance.read") || me.role === "SUPER_ADMIN");
  const showNetwork = dash.network !== undefined && (me.permissions.includes("network.read") || me.role === "SUPER_ADMIN");
  const showMarketing = dash.marketing !== undefined && (me.permissions.includes("promotions.read") || me.role === "SUPER_ADMIN");
  const payStats = dash.finance?.payments ?? {};
  const successCount = payStats["SUCCESSFUL"]?.count ?? 0;
  const failedCount = (payStats["FAILED"]?.count ?? 0) + (payStats["EXPIRED"]?.count ?? 0);
  const successRate = successCount + failedCount > 0 ? Math.round((successCount / (successCount + failedCount)) * 100) : 100;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">Welcome back, {me.name.split(" ")[0]}</h1>
          <p className="text-sm text-muted-foreground">
            {me.role.replace(/_/g, " ")} view · MyWorldConnect · {new Date().toLocaleDateString("en-NG", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
          </p>
        </div>
      </div>

      {/* Management stats */}
      {showManagement ? (
        <section className="space-y-3">
          <SectionTitle>Operations overview</SectionTitle>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            {canCustomers && dash.management.totalCustomers !== null ? (
              <StatCard label="Customers" value={dash.management.totalCustomers} sub={`+${dash.management.newCustomers30 ?? 0} in 30 days`} accent="text-slate-900" onClick={() => goto("customers")} />
            ) : null}
            {canCustomers && dash.management.activeServices !== null ? (
              <StatCard label="Active services" value={dash.management.activeServices} sub="installed & online" onClick={() => goto("customers")} />
            ) : null}
            {canSubscriptions && dash.management.activeSubs !== null ? (
              <StatCard label="Active subscriptions" value={dash.management.activeSubs} sub={`${dash.management.expiringSoon ?? 0} expiring ≤3 days`} onClick={() => goto("subscriptions")} />
            ) : null}
            {dash.management.revenueMonthNaira !== null ? (
              <StatCard label="Revenue (month)" value={naira(dash.management.revenueMonthNaira, false)} sub="purchases + renewals" accent="text-emerald-700" />
            ) : null}
            {canSubscriptions && dash.management.expiringSoon !== null ? (
              <StatCard label="Expiring soon" value={dash.management.expiringSoon} sub="next 3 days" accent={dash.management.expiringSoon > 0 ? "text-amber-600" : "text-slate-900"} onClick={() => goto("subscriptions")} />
            ) : null}
            {canAgents && dash.management.agentSales ? (
              <StatCard label="Agent stock sold" value={dash.management.agentSales.quantitySold ?? 0} sub={`of ${dash.management.agentSales.quantity ?? 0} purchased`} onClick={() => goto("agents")} />
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Finance */}
      {dash.finance && showFinance ? (
        <section className="space-y-3">
          <SectionTitle>Finance</SectionTitle>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <StatCard label="Wallet liabilities" value={naira(dash.finance.walletLiabilitiesNaira, false)} sub="sum of customer balances" accent="text-slate-900" onClick={() => goto("finance")} />
            <StatCard label="Funded this month" value={naira(dash.finance.fundedMonthNaira, false)} accent="text-emerald-700" onClick={() => goto("finance")} />
            <StatCard label="Payment success" value={`${successRate}%`} sub={`${successCount} ok · ${failedCount} failed/expired`} accent={successRate >= 90 ? "text-emerald-700" : "text-amber-600"} onClick={() => goto("finance")} />
            <StatCard label="Refunds" value={naira(dash.finance.refundsNaira, false)} sub="reversed payments" />
            <StatCard label="Pending payments" value={payStats["PENDING"]?.count ?? 0} sub={naira(payStats["PENDING"]?.amount ?? 0, false)} accent="text-amber-600" onClick={() => goto("finance")} />
            <StatCard label="Initiated" value={payStats["INITIATED"]?.count ?? 0} accent="text-slate-900" onClick={() => goto("finance")} />
          </div>
        </section>
      ) : null}

      {/* Network */}
      {dash.network && showNetwork ? (
        <section className="space-y-3">
          <SectionTitle>Network & AAA</SectionTitle>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <StatCard label="Active sessions" value={dash.network.activeSessions} sub="RADIUS sessions online" accent="text-emerald-700" onClick={() => goto("network")} />
            <StatCard label="NAS devices" value={dash.network.nasDevices.length} sub={`${dash.network.nasDevices.filter((d) => d.status === "ONLINE").length} online`} onClick={() => goto("network")} />
            <StatCard label="Enforcement ok" value={dash.network.enforcement["SUCCESS"] ?? 0} sub="gateway operations" />
            <StatCard label="Enforcement failed" value={dash.network.enforcement["FAILED"] ?? 0} sub="retry/escalate" accent={(dash.network.enforcement["FAILED"] ?? 0) > 0 ? "text-red-600" : "text-slate-900"} />
            <StatCard label="Usage (7d)" value={`${dash.network.usageTrend.reduce((a, b) => a + b.gb, 0)} GB`} sub="accounting aggregates" />
          </div>
          <Card>
            <CardContent className="p-4">
              <p className="text-xs font-medium text-muted-foreground">Usage trend — last 7 days (GB)</p>
              <div className="mt-2 h-48">
                {dash.network.usageTrend.length === 0 ? (
                  <EmptyState title="No accounting data yet" hint="Run the processors to simulate Interim-Updates (300s interval)" />
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={dash.network.usageTrend}>
                      <defs>
                        <linearGradient id="usageFill" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#059669" stopOpacity={0.25} />
                          <stop offset="100%" stopColor="#059669" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                      <XAxis dataKey="day" tick={{ fontSize: 11 }} tickFormatter={(v) => v.slice(5)} />
                      <YAxis tick={{ fontSize: 11 }} width={40} />
                      <Tooltip formatter={(v) => [`${v} GB`, "Usage"]} />
                      <Area type="monotone" dataKey="gb" stroke="#059669" strokeWidth={2} fill="url(#usageFill)" />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </div>
            </CardContent>
          </Card>
        </section>
      ) : null}

      {/* FUP */}
      {dash.fup && canFup ? (
        <section className="space-y-3">
          <SectionTitle>Fair Usage Policy</SectionTitle>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <StatCard label="FUP restricted" value={dash.fup.restrictedSubscriptions} sub="throttled subscribers" accent={dash.fup.restrictedSubscriptions > 0 ? "text-red-600" : "text-slate-900"} onClick={() => goto("fup")} />
          </div>
        </section>
      ) : null}

      {/* Marketing */}
      {dash.marketing && showMarketing ? (
        <section className="space-y-3">
          <SectionTitle>Marketing</SectionTitle>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <StatCard label="Active promotions" value={dash.marketing.activePromos} onClick={() => goto("promotions")} />
            <StatCard label="Allocated" value={dash.marketing.allocations["ACTIVE"] ?? 0} sub="live entitlements" onClick={() => goto("promotions")} />
            <StatCard label="Consumed" value={dash.marketing.allocations["CONSUMED"] ?? 0} accent="text-slate-900" />
            <StatCard label="Expired" value={dash.marketing.allocations["EXPIRED"] ?? 0} accent="text-slate-900" />
          </div>
        </section>
      ) : null}

      {/* Lists */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardContent className="p-4">
            <SectionTitle actions={<button className="text-xs text-emerald-700 hover:underline" onClick={() => goto("subscriptions")}>View all</button>}>
              Recent lifecycle events
            </SectionTitle>
            <div className="mt-3 max-h-72 overflow-y-auto">
              {dash.recentEvents.length === 0 ? (
                <EmptyState title="No events yet" hint="Create a subscription or run the processors" />
              ) : (
                <ul className="divide-y">
                  {dash.recentEvents.map((e) => (
                    <li key={e.id} className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs text-slate-700">
                          <span className="font-medium">{e.customer ?? "System"}</span>
                          {" · "}{EVENT_LABELS[e.event] ?? e.event.toLowerCase()}
                          {e.product ? ` · ${e.product}` : ""}
                        </p>
                        {e.note ? <p className="truncate text-[11px] text-muted-foreground">{e.note}</p> : null}
                      </div>
                      <p className="shrink-0 text-[10px] text-muted-foreground">{timeAgo(e.at)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </CardContent>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardContent className="p-4">
              <SectionTitle actions={<button className="text-xs text-emerald-700 hover:underline" onClick={() => goto("subscriptions")}>All</button>}>
                <span className="inline-flex items-center gap-1.5"><CalendarClock className="h-3.5 w-3.5 text-amber-500" /> Expiring within 7 days</span>
              </SectionTitle>
              <div className="mt-2 max-h-44 overflow-y-auto">
                {dash.expiringList.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">Nothing expiring soon.</p>
                ) : (
                  <ul className="divide-y">
                    {dash.expiringList.map((s) => {
                      const d = daysUntil(s.expiry);
                      return (
                        <li key={s.id} className="flex items-center justify-between gap-2 py-1.5">
                          <div className="min-w-0">
                            <p className="truncate text-xs font-medium text-slate-700">{s.customer}</p>
                            <p className="text-[10px] text-muted-foreground">{s.product} · {naira(s.priceNaira, false)}{s.autoRenew ? " · auto-renew" : ""}</p>
                          </div>
                          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${d !== null && d <= 2 ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}`}>
                            {d !== null && d >= 0 ? `${d}d` : "overdue"}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <SectionTitle actions={<button className="text-xs text-emerald-700 hover:underline" onClick={() => goto("support")}>All</button>}>
                Open tickets
              </SectionTitle>
              <div className="mt-2 max-h-44 overflow-y-auto">
                {dash.recentTickets.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">No open tickets.</p>
                ) : (
                  <ul className="divide-y">
                    {dash.recentTickets.map((t) => (
                      <li key={t.id} className="flex items-center justify-between gap-2 py-1.5">
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-slate-700">{t.subject}</p>
                          <p className="text-[10px] text-muted-foreground">{t.reference} · {t.customer ?? "Agent enquiry"}</p>
                        </div>
                        <StatusBadge status={t.priority} className="text-[10px]" />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
