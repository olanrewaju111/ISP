"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Me } from "@/app/page";
import { api, post, patch } from "@/lib/client";
import { cn } from "@/lib/utils";
import { timeAgo } from "@/lib/format";
import { SidebarNav, type NavItem } from "@/components/isp/sidebar";
import {
  DashboardView, CustomersView, SubscriptionsView, ProductsView, AgentsView,
  VouchersView, FinanceView, PromotionsView, FupView, NetworkView, SupportView,
  AdvertisingView, ReportsView, AuditView, SettingsView, AgentPortalView,
} from "@/components/isp/views";
import { HotspotDeviceRecoveryView } from "@/components/isp/hotspot-device-recovery-view";
import { HotspotServiceRemediationView } from "@/components/isp/hotspot-service-remediation-view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { toast } from "sonner";
import {
  Bell, PlayCircle, Search, LogOut, LayoutGrid, Loader2,
} from "lucide-react";

type Notif = { id: string; title: string; body: string; createdAt: string; status: string; relatedType?: string };

const VIEW_TITLES: Record<string, string> = {
  dashboard: "Dashboard", customers: "Customers", subscriptions: "Subscriptions",
  products: "Products & Plans", agents: "Agents", vouchers: "Voucher Inventory",
  finance: "Wallets & Payments", promotions: "Promotions", fup: "FUP Policies",
  network: "Network & AAA", support: "Customer Support", advertising: "Advertising",
  reports: "Reports", audit: "Audit Logs", settings: "Settings", "agent-portal": "Agent Portal",
  "hotspot-device-recovery": "Hotspot Device Recovery",
  "hotspot-service-remediation": "Hotspot Service Remediation",
};

export function Console({ me, onLogout, onRefresh }: { me: Me; onLogout: () => void; onRefresh: () => void }) {
  const [view, setView] = useState<string>(() => me.modules[0] ?? "dashboard");
  const [search, setSearch] = useState("");
  const [notifs, setNotifs] = useState<Notif[]>([]);
  const [unread, setUnread] = useState(0);
  const [runningProcs, setRunningProcs] = useState(false);
  const [navOpen, setNavOpen] = useState(false);

  const canRunProcessors = me.permissions.includes("*") || me.permissions.includes("subscriptions.write");

  // Session-death back-off: after logout/expiry every 30s poll returned 401
  // forever (UNAUTHENTICATED) — an open tab hammered /api/notifications all
  // day. Once the session is dead the poller stops until a fresh mount.
  const notifAuthDeadRef = useRef(false);

  const loadNotifs = useCallback(async () => {
    if (notifAuthDeadRef.current) return;
    try {
      const data = await api<{ notifications: Notif[]; unread: number }>("/api/notifications");
      setNotifs(data.notifications);
      setUnread(data.unread);
    } catch (err) {
      if ((err as { code?: string })?.code === "UNAUTHENTICATED") notifAuthDeadRef.current = true;
      /* other errors are transient — keep polling */
    }
  }, []);

  useEffect(() => {
    loadNotifs();
    const t = setInterval(loadNotifs, 30000);
    return () => clearInterval(t);
  }, [loadNotifs]);

  const runProcessors = async () => {
    setRunningProcs(true);
    try {
      const report = await post<{
        activation: { activated: number };
        renewal: { attempted: number; renewed: number; failed: number };
        expiry: { expired: number };
        accounting: { sessions: number; usageAddedMb: number; anomalies: string[] };
        fup: { evaluated: number; notified: number };
        paymentExpiry: { expired: number };
        rolloverSweep: { forfeited: number; mb: number };
      }>("/api/processors", {});
      toast.success("Processor cycle complete", {
        description: `Activated: ${report.activation.activated} · Renewals: ${report.renewal.renewed}/${report.renewal.attempted} (${report.renewal.failed} failed) · Expired: ${report.expiry.expired} · Accounting ticks: ${report.accounting.sessions} sessions (+${report.accounting.usageAddedMb}MB) · FUP notified: ${report.fup.notified} · Payments expired: ${report.paymentExpiry.expired}${report.rolloverSweep ? ` · Rollover forfeited: ${report.rolloverSweep.forfeited} (${report.rolloverSweep.mb}MB)` : ""}`,
      });
      loadNotifs();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Processor run failed");
    } finally {
      setRunningProcs(false);
    }
  };

  const markAllRead = async () => {
    try {
      await patch("/api/notifications", { markAllRead: true });
      loadNotifs();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to mark notifications read");
    }
  };

  const nav: NavItem[] = useMemo(
    () => [
      ...me.modules.map((m) => ({ key: m, title: VIEW_TITLES[m] ?? m })),
      ...(me.permissions.includes("*") || me.permissions.includes("hotspot.device_rebind")
        ? [{ key: "hotspot-device-recovery", title: VIEW_TITLES["hotspot-device-recovery"] }]
        : []),
      ...(me.permissions.includes("*") || me.permissions.includes("hotspot.service_bind")
        ? [{ key: "hotspot-service-remediation", title: VIEW_TITLES["hotspot-service-remediation"] }]
        : []),
    ],
    [me.modules, me.permissions],
  );

  const goto = (v: string) => {
    setView(v);
    setNavOpen(false);
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!search.trim()) return;
    setView("customers");
    window.dispatchEvent(new CustomEvent("hfx-search", { detail: search.trim() }));
  };

  const viewProps = { me, goto, runProcessors };

  return (
    <div className="flex min-h-screen">
      <SidebarNav
        items={nav}
        active={view}
        onNavigate={goto}
        me={me}
        onLogout={onLogout}
        open={navOpen}
        onOpenChange={setNavOpen}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Topbar */}
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-white/95 px-4 backdrop-blur">
          <Button variant="outline" size="sm" className="lg:hidden" onClick={() => setNavOpen(true)} aria-label="Open menu" title="Menu">
            <LayoutGrid className="h-4 w-4" />
          </Button>
          <h2 className="hidden shrink-0 text-sm font-semibold text-slate-800 sm:block">{VIEW_TITLES[view] ?? view}</h2>
          <form onSubmit={handleSearch} className="relative ml-auto w-full max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customers..."
              className="h-9 pl-8"
            />
          </form>
          {canRunProcessors ? (
            <Button
              size="sm"
              variant="outline"
              onClick={runProcessors}
              disabled={runningProcs}
              className="shrink-0 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
              title="Run activation, renewal, expiry, accounting and FUP processors"
            >
              {runningProcs ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
              <span className="hidden md:inline">Run processors</span>
            </Button>
          ) : null}
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="icon" className="relative shrink-0" aria-label="Notifications">
                <Bell className="h-4 w-4" />
                {unread > 0 ? (
                  <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[10px] font-semibold text-white">
                    {unread > 9 ? "9+" : unread}
                  </span>
                ) : null}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 p-0">
              <div className="flex items-center justify-between border-b px-3 py-2">
                <p className="text-xs font-semibold">Notifications</p>
                <button className="text-xs text-emerald-700 hover:underline" onClick={markAllRead}>Mark all read</button>
              </div>
              <ScrollArea className="max-h-80">
                {notifs.length === 0 ? (
                  <p className="px-3 py-6 text-center text-xs text-muted-foreground">No notifications yet. Run the processors to generate lifecycle events.</p>
                ) : (
                  notifs.map((n) => (
                    <div key={n.id} className={cn("border-b px-3 py-2.5 last:border-0", n.status === "READ" && "opacity-60")}>
                      <p className="text-xs font-semibold text-slate-800">{n.title}</p>
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{n.body}</p>
                      <p className="mt-1 text-[10px] text-muted-foreground">{timeAgo(n.createdAt)}{n.relatedType ? ` · ${n.relatedType}` : ""}</p>
                    </div>
                  ))
                )}
              </ScrollArea>
            </PopoverContent>
          </Popover>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="flex shrink-0 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-100">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-600 text-xs font-semibold text-white">
                  {me.name.split(" ").map((s) => s[0]).slice(0, 2).join("")}
                </span>
                <span className="hidden text-left md:block">
                  <span className="block text-xs font-medium leading-tight">{me.name}</span>
                  <span className="block text-[10px] leading-tight text-muted-foreground">{me.role.replace(/_/g, " ")}</span>
                </span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>
                <p className="text-xs font-medium">{me.email}</p>
                <p className="text-[10px] font-normal text-muted-foreground">{me.role.replace(/_/g, " ")}</p>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onLogout} className="text-red-600">
                <LogOut className="mr-2 h-4 w-4" /> Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>

        {/* Main content */}
        <main className="min-w-0 flex-1 p-4 md:p-6">
          <div className="mx-auto w-full max-w-7xl">
            {view === "dashboard" ? <DashboardView {...viewProps} /> : null}
            {view === "customers" ? <CustomersView {...viewProps} /> : null}
            {view === "subscriptions" ? <SubscriptionsView {...viewProps} /> : null}
            {view === "products" ? <ProductsView {...viewProps} /> : null}
            {view === "agents" ? <AgentsView {...viewProps} /> : null}
            {view === "vouchers" ? <VouchersView {...viewProps} /> : null}
            {view === "finance" ? <FinanceView {...viewProps} /> : null}
            {view === "promotions" ? <PromotionsView {...viewProps} /> : null}
            {view === "fup" ? <FupView {...viewProps} /> : null}
            {view === "network" ? <NetworkView {...viewProps} /> : null}
            {view === "support" ? <SupportView {...viewProps} /> : null}
            {view === "advertising" ? <AdvertisingView {...viewProps} /> : null}
            {view === "reports" ? <ReportsView {...viewProps} /> : null}
            {view === "audit" ? <AuditView {...viewProps} /> : null}
            {view === "settings" ? <SettingsView {...viewProps} /> : null}
            {view === "agent-portal" ? <AgentPortalView {...viewProps} /> : null}
            {view === "hotspot-device-recovery" ? <HotspotDeviceRecoveryView me={me} /> : null}
            {view === "hotspot-service-remediation" ? <HotspotServiceRemediationView me={me} /> : null}
          </div>
        </main>
      </div>
    </div>
  );
}

export type ViewProps = {
  me: Me;
  goto: (view: string) => void;
  runProcessors: () => Promise<void>;
};
