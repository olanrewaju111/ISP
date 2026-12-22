"use client";

import type { Me } from "@/app/page";
import { cn } from "@/lib/utils";
import { Radio, LogOut, Menu, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

export type NavItem = { key: string; title: string };

const GROUPS: { label: string; keys: string[] }[] = [
  { label: "Overview", keys: ["dashboard", "reports"] },
  { label: "Subscribers", keys: ["customers", "subscriptions", "support", "hotspot-device-recovery"] },
  { label: "Commerce", keys: ["products", "finance", "vouchers", "agents", "promotions"] },
  { label: "Network", keys: ["network", "fup"] },
  { label: "Growth", keys: ["advertising"] },
  { label: "Governance", keys: ["audit", "settings"] },
];

function NavList({ items, active, onNavigate }: { items: NavItem[]; active: string; onNavigate: (k: string) => void }) {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const portal = byKey.get("agent-portal");
  return (
    <nav className="flex-1 space-y-4 overflow-y-auto px-3 py-3">
      {GROUPS.map((g) => {
        const groupItems = g.keys.map((k) => byKey.get(k)).filter(Boolean) as NavItem[];
        if (groupItems.length === 0) return null;
        return (
          <div key={g.label}>
            <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{g.label}</p>
            <ul className="space-y-0.5">
              {groupItems.map((i) => (
                <li key={i.key}>
                  <button
                    onClick={() => onNavigate(i.key)}
                    aria-current={active === i.key ? "page" : undefined}
                    className={cn(
                      "w-full rounded-lg px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400",
                      active === i.key
                        ? "bg-emerald-600/15 font-medium text-emerald-300 ring-1 ring-emerald-600/30"
                        : "text-slate-300 hover:bg-slate-800/80 hover:text-white",
                    )}
                  >
                    {i.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {portal ? (
        <div>
          <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Channel</p>
          <ul className="space-y-0.5">
            <li>
              <button
                onClick={() => onNavigate("agent-portal")}
                aria-current={active === "agent-portal" ? "page" : undefined}
                className={cn(
                  "w-full rounded-lg px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400",
                  active === "agent-portal"
                    ? "bg-emerald-600/15 font-medium text-emerald-300 ring-1 ring-emerald-600/30"
                    : "text-slate-300 hover:bg-slate-800/80 hover:text-white",
                )}
              >
                {portal.title}
              </button>
            </li>
          </ul>
        </div>
      ) : null}
    </nav>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2.5 px-5 py-4">
      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 ring-1 ring-emerald-500/30">
        <Radio className="h-5 w-5 text-emerald-400" />
      </div>
      <div>
        <p className="text-sm font-semibold text-white">MyWorldConnect</p>
        <p className="text-[10px] tracking-wide text-slate-400">Connect. Access. Thrive.</p>
        <p className="text-[10px] text-slate-400">Subscriber Management</p>
      </div>
    </div>
  );
}

export function SidebarNav({
  items, active, onNavigate, me, onLogout, open, onOpenChange,
}: {
  items: NavItem[]; active: string; onNavigate: (k: string) => void;
  me: Me; onLogout: () => void; open: boolean; onOpenChange: (v: boolean) => void;
}) {
  const userCard = (
    <div className="border-t border-slate-800 px-4 py-3">
      <p className="truncate text-xs font-medium text-slate-200">{me.name}</p>
      <p className="truncate text-[10px] text-slate-400">{me.role.replace(/_/g, " ")}{me.agent ? ` · ${me.agent.businessName}` : ""}</p>
      <button onClick={onLogout} className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400 hover:text-red-400">
        <LogOut className="h-3 w-3" /> Sign out
      </button>
    </div>
  );
  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col bg-slate-950 lg:flex">
        <Brand />
        <NavList items={items} active={active} onNavigate={onNavigate} />
        {userCard}
      </aside>
      {/* Mobile drawer */}
      <div className="lg:hidden">
        <Sheet open={open} onOpenChange={onOpenChange}>
          <SheetTrigger asChild>
            <span />
          </SheetTrigger>
          <SheetContent side="left" className="bg-slate-950 p-0 [&>button]:hidden">
            <div className="flex h-full flex-col">
              <div className="flex items-center justify-between">
                <SheetTitle asChild>
                  <div><Brand /></div>
                </SheetTitle>
                <Button variant="ghost" size="icon" className="mr-2 text-slate-400" onClick={() => onOpenChange(false)} aria-label="Close navigation menu" title="Close navigation menu">
                  <X className="h-4 w-4" />
                </Button>
              </div>
              <NavList items={items} active={active} onNavigate={onNavigate} />
              {userCard}
            </div>
          </SheetContent>
        </Sheet>
        {/* floating trigger for mobile handled by topbar button */}
        <span className="hidden" >
          <Menu className="h-4 w-4" />
        </span>
      </div>
    </>
  );
}
