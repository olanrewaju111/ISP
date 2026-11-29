"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { naira, fmtDate, fmtDateTime } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, StatCard, ErrorNote, SectionTitle } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { SaleSuccessPanel, type SaleReceipt } from "@/components/isp/voucher-receipt";
import type { Me } from "@/app/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { ShoppingCart, ScanLine, RefreshCcw, Package, Ticket, ChevronLeft, ChevronRight, CheckCircle2, EyeOff, TrendingUp, Download, Wallet as WalletIcon, Banknote, ShieldCheck, LogOut, Landmark } from "lucide-react";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import { SearchableOptionPicker } from "@/components/isp/searchable-picker";
import { Badge } from "@/components/ui/badge";

type AgentData = {
  id: string; code: string; businessName: string; contactName: string; status: string;
  region: string; purchaseLimitNaira: number; monthlySpendNaira: number;
  wallet: {
    balanceNaira: number; totalFundedNaira: number; totalSpentNaira: number;
    recentLedger: { reference: string; direction: string; type: string; amountNaira: number; balanceAfterNaira: number; note: string | null; createdAt: string }[];
  } | null;
  inventory: { product: string; productCode: string; quantity: number; sold: number; costNaira: number }[];
};

type VoucherRow = {
  id: string; code: string; status: string; product: string; productCode: string;
  agent: string | null; agentCode: string | null;
  wholesaleNaira: number; retailNaira: number;
  soldAt: string | null; redeemedAt: string | null; redeemedBy: string | null;
  expiresAt: string | null; createdAt: string;
};

type CodesPage = {
  total: number; page: number; pageSize: number;
  byStatus: Record<string, number>;
  vouchers: VoucherRow[];
};

/** Agent portal pages — one screen each per UI-UX §5 (dashboard, codes,
 *  inventory, sales report, payouts) instead of one long scroll. */
type AgentPage = "dashboard" | "codes" | "inventory" | "report" | "payouts";

const AGENT_PAGES: { key: AgentPage; label: string }[] = [
  { key: "dashboard", label: "Dashboard" },
  { key: "codes", label: "My voucher codes" },
  { key: "inventory", label: "Inventory" },
  { key: "report", label: "Sales report" },
  { key: "payouts", label: "Payouts" },
];

export function AgentPortalView({ me }: ViewProps) {
  const [agents, setAgents] = useState<AgentData[]>([]);
  const [agent, setAgent] = useState<AgentData | null>(null);
  const [loading, setLoading] = useState(true);
  const [buyOpen, setBuyOpen] = useState(false);
  const [sellOpen, setSellOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<AgentPage>("dashboard");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api<{ agents: AgentData[] }>("/api/agents");
      setAgents(d.agents);
      const mine = me.agentId ? d.agents.find((a) => a.id === me.agentId) : null;
      setAgent(mine ?? d.agents[0] ?? null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load agent data");
    } finally {
      setLoading(false);
    }
  }, [me.agentId]);

  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  const refreshAll = () => { load(); setRefreshKey((k) => k + 1); };

  if (loading) return <Spinner label="Loading agent portal..." />;
  if (!agent) return <EmptyState title="No agent linked to this account" />;

  const stock = agent.inventory.reduce((a, i) => a + i.quantity, 0);
  const sold = agent.inventory.reduce((a, i) => a + i.sold, 0);
  const cost = agent.inventory.reduce((a, i) => a + i.quantity * i.costNaira, 0);

  return (
    <div className="space-y-4">
      <div className="rounded-xl border bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-lg font-semibold text-slate-900">{agent.businessName}</p>
            <p className="text-xs text-muted-foreground">{agent.code} · {agent.contactName} · {agent.region} · {me.email}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={agent.status} />
            <Button variant="outline" size="sm" onClick={refreshAll}><RefreshCcw className="h-3.5 w-3.5" /></Button>
            <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => setBuyOpen(true)}>
              <ShoppingCart className="h-4 w-4" /> Buy wholesale stock
            </Button>
            <Button size="sm" variant="outline" onClick={() => setSellOpen(true)}>
              <ScanLine className="h-4 w-4" /> Record sale
            </Button>
          </div>
        </div>
      </div>

      {/* One page per agent concern (UI-UX §5 agent screens): the dashboard
          overview, then individual pages for voucher codes, inventory and the
          sales report. Buy / Record sale stay reachable from every page. */}
      <nav aria-label="Agent portal pages" className="flex flex-wrap items-center gap-1.5">
        {AGENT_PAGES.map((p) => (
          <button
            key={p.key}
            onClick={() => setPage(p.key)}
            aria-current={page === p.key ? "page" : undefined}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
              page === p.key
                ? "border-emerald-600 bg-emerald-600 text-white"
                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
            }`}
          >
            {p.label}
          </button>
        ))}
      </nav>

      {page === "dashboard" ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <StatCard label="Wallet balance" value={naira(agent.wallet?.balanceNaira ?? 0, false)} sub="prepaid — buys debit it" accent="text-emerald-700" />
            <StatCard label="Stock in hand" value={stock} sub="unsold vouchers" />
            <StatCard label="Units sold" value={sold} sub="retail sales recorded" accent="text-emerald-700" />
            <StatCard label="Stock at cost" value={naira(cost, false)} sub="wholesale value" />
            <StatCard label="Monthly limit used" value={naira(agent.monthlySpendNaira, false)} sub={`of ${naira(agent.purchaseLimitNaira, false)}`} accent={agent.monthlySpendNaira / agent.purchaseLimitNaira > 0.8 ? "text-amber-600" : "text-slate-900"} />
          </div>

          {agent.wallet ? (
            <div className="rounded-xl border bg-white shadow-sm">
              <div className="border-b px-4 py-3">
                <SectionTitle><span className="inline-flex items-center gap-1.5"><WalletIcon className="h-3.5 w-3.5 text-emerald-600" /> Prepaid wallet — append-only ledger</span></SectionTitle>
              </div>
              {agent.wallet.recentLedger.length === 0 ? (
                <EmptyState title="No wallet activity yet" hint="Purchases debit this wallet; funding is recorded by Heedfx staff against bank transfer references — see the funding card below for where to send money" />
              ) : (
                <ul className="divide-y">
                  {agent.wallet.recentLedger.slice(0, 5).map((l) => (
                    <li key={l.reference} className="flex items-center justify-between px-4 py-2.5 text-sm">
                      <div className="min-w-0">
                        <p className="truncate font-medium text-slate-800">{l.type.replaceAll("_", " ")} <span className="font-mono text-xs text-muted-foreground">{l.reference}</span></p>
                        <p className="truncate text-xs text-muted-foreground">{l.note ?? ""}</p>
                      </div>
                      <div className="text-right tabular-nums">
                        <p className={l.amountNaira >= 0 ? "font-medium text-emerald-700" : "font-medium text-slate-800"}>{l.amountNaira >= 0 ? "+" : ""}{naira(l.amountNaira, false)}</p>
                        <p className="text-xs text-muted-foreground">balance {naira(l.balanceAfterNaira, false)}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {/* §38: funding instructions sit directly under the wallet card — the
              payee details answer the question the ledger raises ("how do I
              get money IN?") without leaving the dashboard. */}
          <FundingInstructions />

          <AgentSessionsCard />

          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            Every voucher you own is traceable; recording a sale marks it SOLD — redemption happens later when the customer activates the code. A code cannot be redeemed twice.
          </div>
        </>
      ) : null}

      {page === "codes" ? <AgentVoucherCodes agent={agent} refreshKey={refreshKey} /> : null}

      {page === "inventory" ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatCard label="Stock in hand" value={stock} sub="unsold vouchers" />
            <StatCard label="Units sold" value={sold} sub="retail sales recorded" accent="text-emerald-700" />
            <StatCard label="Stock at cost" value={naira(cost, false)} sub="wholesale value" />
          </div>
          <div className="rounded-xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3">
              <SectionTitle><span className="inline-flex items-center gap-1.5"><Package className="h-3.5 w-3.5 text-emerald-600" /> Inventory (cost snapshot preserved)</span></SectionTitle>
            </div>
            {agent.inventory.length === 0 ? (
              <EmptyState title="No stock yet" hint="Use 'Buy wholesale stock' to purchase voucher inventory" />
            ) : (
              <ul className="divide-y">
                {agent.inventory.map((i) => (
                  <li key={i.productCode} className="flex items-center justify-between px-4 py-3">
                    <div>
                      <p className="text-sm font-medium text-slate-800">{i.product}</p>
                      <p className="text-xs text-muted-foreground">{i.productCode} · unit cost {naira(i.costNaira, false)}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-sm tabular-nums"><b>{i.quantity}</b> in stock · {i.sold} sold</p>
                      <p className="text-xs text-muted-foreground">est. retail value ~{naira(i.quantity * i.costNaira * 1.35, false)}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}

      {page === "report" ? <AgentSalesReport agent={agent} me={me} /> : null}

      {page === "payouts" ? <AgentPayouts /> : null}

      <AgentBuyDialog agent={agent} open={buyOpen} onClose={() => setBuyOpen(false)} onDone={() => { setBuyOpen(false); refreshAll(); }} />
      <AgentSellDialogInline agent={agent} open={sellOpen} onClose={() => setSellOpen(false)} onDone={() => { setSellOpen(false); refreshAll(); }} />
    </div>
  );
}

// §38: wallet funding instructions — the payee details agents transfer to
// before staff record the AGENT_FUNDING credit. Read-only by construction:
// the payload comes from GET /api/agents/funding-account (requireUser) and
// the only write path is PATCH /api/settings under settings.write
// (SUPER_ADMIN, audited, NUBAN-canonicalised) — an agent account can never
// repoint the payee, and the endpoint computes `configured` server-side so a
// half-published account shows an honest "contact finance" empty state
// instead of missing fields.
type FundingInfo = {
  bankName: string; accountName: string; accountNumber: string;
  note: string | null; configured: boolean;
};

function FundingInstructions() {
  const [data, setData] = useState<FundingInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api<FundingInfo>("/api/agents/funding-account")
      .then((d) => { if (alive) { setData(d); setErr(null); } })
      .catch((e) => { if (alive) setErr(e instanceof Error ? e.message : "Funding details failed to load"); });
    return () => { alive = false; };
  }, []);

  const copy = (text: string, label: string) => {
    navigator.clipboard?.writeText(text);
    toast.success(`${label} copied to clipboard`);
  };

  return (
    <div className="rounded-xl border bg-white shadow-sm">
      <div className="border-b px-4 py-3">
        <SectionTitle>
          <span className="inline-flex items-center gap-1.5"><Landmark className="h-3.5 w-3.5 text-emerald-600" /> Wallet funding — where to send money</span>
        </SectionTitle>
      </div>
      {err ? (
        <div className="px-4 py-3"><ErrorNote message={err} /></div>
      ) : !data ? (
        <div className="px-4 py-4"><Spinner label="Loading funding details..." /></div>
      ) : !data.configured ? (
        <EmptyState title="Funding details not published yet" hint="Heedfx finance publishes the payee account in Settings → FUNDING — meanwhile contact finance directly for the account details." />
      ) : (
        <>
          <div className="grid gap-3 px-4 py-3 sm:grid-cols-3">
            <div>
              <p className="text-xs text-muted-foreground">Bank</p>
              <p className="text-sm font-medium text-slate-800">{data.bankName}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Account name</p>
              <p className="text-sm font-medium text-slate-800">{data.accountName}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Account number</p>
              <div className="flex items-center gap-2">
                <p className="font-mono text-sm font-semibold tracking-wider text-slate-900">{data.accountNumber}</p>
                <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => copy(data.accountNumber, "Account number")}>Copy</Button>
              </div>
            </div>
          </div>
          {data.note ? <p className="border-t px-4 py-2.5 text-xs text-slate-600">{data.note}</p> : null}
          <p className="rounded-b-xl border-t bg-slate-50 px-4 py-2 text-xs text-slate-600">
            After transferring, share the bank reference with Heedfx finance — staff record the funding against it (duplicate-proof). Details are maintained by Heedfx finance.
          </p>
        </>
      )}
    </div>
  );
}

// BR-045 self-service device sessions (RUNBOOK §37) — the §36 customer
// "Devices & sign-in" screen folded into the agent portal. Lists THIS user's
// live sign-ins (device, IP, stamps, which row is THIS device) and revokes
// one device or all others. Rail discipline identical to the customer plane:
// sign-out-everywhere here always preserves the session the caller is
// holding; the header's Sign out stays the current-device rail; a password
// reset (an administrator rotates the credential) stays the kill-everything
// rail — spelled out in the confirm dialog so the three never blur together.
type AgentSessionRow = { id: string; deviceLabel: string | null; ipAddress: string | null; createdAt: string; expiresAt: string; current: boolean };

/** Staff-plane device rows store the raw browser UA — shorten it honestly
 *  (Browser · OS) with a raw-prefix fallback for non-browser clients. */
function shortDeviceLabel(ua: string | null): string {
  if (!ua || !ua.trim()) return "Unnamed device";
  const browser = /Edg(e)?\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : null;
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  if (browser && os) return `${browser} · ${os}`;
  const t = ua.trim().slice(0, 48);
  return t.length < ua.trim().length ? `${t}…` : t;
}

function AgentSessionsCard() {
  const [sessions, setSessions] = useState<AgentSessionRow[] | null>(null);
  const [cap, setCap] = useState<number | null>(null);
  const [error, setError] = useState(false);
  // which mutation is in flight: "others" or "one:<id>" — drives the busy
  // flags without blocking unrelated rows
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmOthers, setConfirmOthers] = useState(false);

  const load = useCallback(async () => {
    // all setState after the await — mount-effect safe (same pattern as the
    // portal's DevicesCard and PortalSupport)
    try {
      const d = await api<{ cap: number; sessions: AgentSessionRow[] }>("/api/auth/sessions");
      setSessions(d.sessions);
      setCap(d.cap);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  const revokeOne = async (id: string) => {
    setBusy(`one:${id}`);
    try {
      await post("/api/auth/sessions", { action: "REVOKE_ONE", sessionId: id });
      toast.success("Device signed out");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Sign out failed");
    } finally {
      setBusy(null);
    }
  };

  const revokeOthers = async () => {
    setBusy("others");
    try {
      const d = await post<{ revoked: number }>("/api/auth/sessions", { action: "REVOKE_OTHERS" });
      toast.success(`${d.revoked} other device session${d.revoked === 1 ? "" : "s"} signed out — this device stays signed in.`);
      setConfirmOthers(false);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Sign out failed");
    } finally {
      setBusy(null);
    }
  };

  const others = sessions ? sessions.filter((s) => !s.current) : [];

  return (
    <div className="rounded-xl border bg-white shadow-sm">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
        <SectionTitle><span className="inline-flex items-center gap-1.5"><ShieldCheck className="h-3.5 w-3.5 text-emerald-600" /> Devices &amp; sign-in</span></SectionTitle>
        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => void load()} aria-label="Refresh device sessions" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
      </div>
      <div className="space-y-2 p-4">
        {error ? (
          <div className="space-y-2">
            <ErrorNote message="Couldn't load your device sessions." />
            <Button variant="outline" size="sm" onClick={() => void load()}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
          </div>
        ) : sessions === null ? (
          <Spinner label="Loading device sessions..." />
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {sessions.length} live session{sessions.length === 1 ? "" : "s"}
              {cap ? ` — the newest ${cap} stay signed in; a new sign-in signs out the oldest.` : ""}
            </p>
            <ul className="space-y-1.5">
              {sessions.map((s) => (
                <li key={s.id} className={`rounded-lg border px-3 py-2 text-sm ${s.current ? "border-emerald-200 bg-emerald-50/60" : "bg-white"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <b className="truncate" title={s.deviceLabel ?? undefined}>{shortDeviceLabel(s.deviceLabel)}</b>
                        {s.current ? <Badge className="bg-emerald-600 hover:bg-emerald-700">This device</Badge> : null}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {s.ipAddress ?? "IP not recorded"} · signed in {fmtDateTime(s.createdAt)} · expires {fmtDateTime(s.expiresAt)}
                      </span>
                    </span>
                    {!s.current ? (
                      <Button variant="outline" size="sm" className="shrink-0" disabled={busy !== null} onClick={() => void revokeOne(s.id)}>
                        <LogOut className="mr-1.5 h-4 w-4" /> {busy === `one:${s.id}` ? "Signing out..." : "Sign out"}
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            {others.length > 0 ? (
              <Button variant="outline" size="sm" className="border-red-200 text-red-700 hover:bg-red-50" disabled={busy !== null} onClick={() => setConfirmOthers(true)}>
                <LogOut className="mr-1.5 h-4 w-4" /> Sign out other devices ({others.length})
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">No other devices signed in.</p>
            )}
          </>
        )}
      </div>
      <ConfirmActionDialog
        open={confirmOthers}
        onOpenChange={setConfirmOthers}
        title="Sign out other devices?"
        body={`Signs out ${others.length} other device${others.length === 1 ? "" : "s"} below. The device you are using stays signed in. This does NOT change your password — if a sign-in was not yours, also ask a Heedfx administrator to rotate the credential (a password reset signs out everything, including this device).`}
        confirmLabel="Sign out others"
        destructive
        busy={busy === "others"}
        onConfirm={() => void revokeOthers()}
      />
    </div>
  );
}

/**
 * BR-013 traceability on the agent dashboard: lists the voucher codes this agent
 * actually owns, filterable by lifecycle status, so a wholesale purchase is
 * immediately visible code-by-code (FR-VCH-008/009).
 */
function AgentVoucherCodes({ agent, refreshKey }: { agent: AgentData; refreshKey: number }) {
  const [status, setStatus] = useState<"PURCHASED" | "SOLD" | "REDEEMED" | "ALL">("PURCHASED");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<CodesPage | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const pageSize = 10;

  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (status !== "ALL") params.set("status", status);
      if (query) params.set("q", query);
      const d = await api<CodesPage>(`/api/vouchers?${params.toString()}`);
      setData(d);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load voucher codes");
    } finally {
      setLoading(false);
    }
  }, [status, page, query]);

  useEffect(() => { void Promise.resolve().then(load); }, [load, refreshKey]);
  useEffect(() => { setPage(1); }, [status, query]);

  // Chip counts must be status-independent — fetch scoped totals once per refresh
  useEffect(() => {
    api<CodesPage>("/api/vouchers?page=1&pageSize=1")
      .then((d) => setCounts(d.byStatus ?? {}))
      .catch(() => { });
  }, [refreshKey]);

  const chips: { key: typeof status; label: string; count: number }[] = [
    { key: "PURCHASED", label: "In stock", count: counts.PURCHASED ?? 0 },
    { key: "SOLD", label: "Sold", count: counts.SOLD ?? 0 },
    { key: "REDEEMED", label: "Redeemed", count: counts.REDEEMED ?? 0 },
    { key: "ALL", label: "All", count: (counts.PURCHASED ?? 0) + (counts.SOLD ?? 0) + (counts.REDEEMED ?? 0) },
  ];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="rounded-xl border bg-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <SectionTitle><span className="inline-flex items-center gap-1.5"><Ticket className="h-3.5 w-3.5 text-emerald-600" /> My voucher codes — masked until sold</span></SectionTitle>
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search code e.g. HFXV-…"
          className="h-8 w-52 text-xs"
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 px-4 pt-3">
        {chips.map((c) => (
          <button
            key={c.key}
            onClick={() => setStatus(c.key)}
            className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
              status === c.key
                ? "border-emerald-600 bg-emerald-600 text-white"
                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
            }`}
          >
            {c.label} <span className="tabular-nums opacity-80">{c.count}</span>
          </button>
        ))}
      </div>
      {loading ? (
        <Spinner label="Loading codes..." />
      ) : !data || data.vouchers.length === 0 ? (
        <EmptyState
          title={status === "PURCHASED" ? "No codes in stock" : "No codes here yet"}
          hint={status === "PURCHASED" ? "Use 'Buy wholesale stock' — purchased codes appear here instantly" : "Try another filter or search"}
        />
      ) : (
        <>
          <ul className="divide-y px-4">
            {data.vouchers.map((v) => (
              <li key={v.id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  {/* Codes arrive masked from the API (last 6 digits hidden) —
                      the full code is only ever revealed on the sale receipt. */}
                  <p
                    className="inline-flex items-center gap-1.5 font-mono text-sm font-semibold text-slate-800"
                    title="Masked for security — the full code is only revealed on the sale receipt"
                  >
                    {v.code}
                    <EyeOff className="h-3 w-3 shrink-0 text-slate-400" />
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {v.product} · wholesale {naira(v.wholesaleNaira, false)} · retail {naira(v.retailNaira, false)}
                    {v.soldAt ? ` · sold ${fmtDate(v.soldAt)}` : ""}
                    {v.redeemedAt ? ` · redeemed ${fmtDate(v.redeemedAt)}` : ""}
                    {v.redeemedBy ? ` → ${v.redeemedBy}` : ""}
                  </p>
                </div>
                <StatusBadge status={v.status} />
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between border-t px-4 py-2">
            <p className="text-xs text-muted-foreground">
              {total === 0 ? "0" : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total}`} codes
            </p>
            <div className="flex items-center gap-1">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                <ChevronLeft className="h-3.5 w-3.5" />
              </Button>
              <span className="px-1 text-xs tabular-nums text-muted-foreground">{page}/{pages}</span>
              <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function AgentBuyDialog({ agent, open, onClose, onDone }: {
  agent: AgentData; open: boolean; onClose: () => void; onDone: () => void;
}) {
  const [products, setProducts] = useState<{ id: string; name: string; wholesaleNaira: number }[]>([]);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("50");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<{ codes: string[]; totalCostNaira: number; remainingLimitNaira: number; walletBalanceNaira: number } | null>(null);
  const [optionsError, setOptionsError] = useState(false);
  const [optionsLoaded, setOptionsLoaded] = useState(false);

  const loadOptions = () => {
    setOptionsError(false);
    setOptionsLoaded(false);
    // Dedicated purchase-options rail: the general catalogue hides wholesale
    // prices from agents (adversarial hardening), so filtering it by price here
    // used to yield an always-empty "Select product" list.
    api<{ products: { id: string; name: string; wholesaleNaira: number }[] }>("/api/vouchers/purchase-options").then((d) => {
      setProducts(d.products.map((p) => ({ id: p.id, name: p.name, wholesaleNaira: p.wholesaleNaira })));
      setOptionsLoaded(true);
    }).catch(() => { setProducts([]); setOptionsError(true); });
  };

  useEffect(() => {
    if (!open) return;
    setReceipt(null);
    setError(null);
    loadOptions();
  }, [open]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ transferred: number; totalCostNaira: number; remainingLimitNaira: number; walletBalanceNaira: number; codes: string[] }>("/api/vouchers", {
        action: "AGENT_PURCHASE", agentId: agent.id, productId, quantity: Number(quantity),
      });
      // codes arrive masked (last 6 digits hidden) — security: no full codes in
      // purchase receipts; each sale reveals its own code on the retail receipt.
      setReceipt({ codes: res.codes ?? [], totalCostNaira: res.totalCostNaira, remainingLimitNaira: res.remainingLimitNaira, walletBalanceNaira: res.walletBalanceNaira });
      toast.success(`Received ${res.transferred} vouchers · cost ${naira(res.totalCostNaira, false)} · wallet left ${naira(res.walletBalanceNaira, false)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Purchase failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{receipt ? "Purchase received" : "Wholesale purchase"}</DialogTitle>
        </DialogHeader>
        {receipt ? (
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              <div className="text-sm">
                <p className="font-medium text-emerald-800">{receipt.codes.length} vouchers transferred to {agent.businessName}</p>
                <p className="text-xs text-emerald-700">Cost {naira(receipt.totalCostNaira, false)} debited from your prepaid wallet — balance {naira(receipt.walletBalanceNaira, false)}. Monthly limit left {naira(receipt.remainingLimitNaira, false)}.</p>
                <p className="mt-1 text-xs text-emerald-700">Codes are masked for security — the full code appears only on the receipt when you record each retail sale.</p>
              </div>
            </div>
            <div className="max-h-44 overflow-y-auto rounded-lg border bg-slate-50 px-3 py-2">
              <ul className="space-y-1 font-mono text-xs text-slate-700">
                {receipt.codes.map((c) => <li key={c}>{c}</li>)}
              </ul>
            </div>
            <DialogFooter>
              <Button className="bg-emerald-600 hover:bg-emerald-700" onClick={onDone}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="wholesale-product-search">Product</Label>
                {/* Searchable picker (was an unsearchable <Select>): wholesale
                    options grow with the catalogue — "1gb", "500" or a plan
                    name fragment all find the right row (§38 pattern). */}
                <SearchableOptionPicker
                  inputId="wholesale-product-search"
                  ariaLabel="Wholesale product"
                  disabled={busy}
                  value={productId}
                  onValueChange={setProductId}
                  placeholder="Search products — name or price…"
                  options={products.map((p) => ({
                    value: p.id,
                    title: p.name,
                    badge: naira(p.wholesaleNaira, false),
                    keywords: `${p.wholesaleNaira}`,
                  }))}
                />
                {optionsError && (
                  <p className="text-xs text-amber-400">
                    Couldn&apos;t load products — <button type="button" className="underline" onClick={loadOptions}>Retry</button>
                  </p>
                )}
                {!optionsError && optionsLoaded && products.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No wholesale-purchasable plans yet — the administrator must set a wholesale price on at least one ACTIVE plan.
                  </p>
                )}
              </div>
              <div className="space-y-1.5"><Label>Quantity</Label><Input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} min={1} max={500} /></div>
            </div>
            <ErrorNote message={error} />
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
              <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !productId} onClick={submit}>
                {busy ? "Transferring..." : "Buy"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

type InventoryCode = {
  id: string; code: string; product: string; productCode: string;
  retailNaira: number; createdAt: string; expiresAt: string | null;
};
type StockProduct = { productId: string; product: string; productCode: string; count: number; retailNaira: number; minRetailNaira: number | null; maxRetailNaira: number | null };
type InventoryPage = { total: number; returned: number; products: StockProduct[]; codes: InventoryCode[] };

function AgentSellDialogInline({ agent, open, onClose, onDone }: {
  agent: AgentData; open: boolean; onClose: () => void; onDone: () => void;
}) {
  const [products, setProducts] = useState<StockProduct[]>([]);
  const [stockTotal, setStockTotal] = useState(0);
  const [stockError, setStockError] = useState(false);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [customPrice, setCustomPrice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<SaleReceipt | null>(null);

  const loadStock = () => {
    setStockError(false);
    // Sell-order stock feed — exact per-product counts plus the FIFO code list
    // (pageSize=1: only the counts are needed; AGENT_SELL claims oldest-first
    // within the chosen product automatically).
    api<InventoryPage>("/api/vouchers/inventory?pageSize=1").then((d) => {
      setProducts(d.products ?? []);
      setStockTotal(d.total);
    }).catch(() => { setProducts([]); setStockTotal(0); setStockError(true); });
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setReceipt(null);
    setProductId("");
    setQuantity("1");
    setCustomPrice("");
    loadStock();
  }, [open, agent.id]);

  const selected = products.find((p) => p.productId === productId);
  const qty = Math.max(1, Number(quantity) || 1);
  const overStock = !!selected && qty > selected.count;
  const priceNum = customPrice.trim() === "" ? null : Number(customPrice);
  const priceInvalid = priceNum !== null && (!Number.isFinite(priceNum) || priceNum <= 0 || (!!selected && ((selected.minRetailNaira !== null && priceNum < selected.minRetailNaira) || (selected.maxRetailNaira !== null && priceNum > selected.maxRetailNaira))));
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ items: SaleReceipt["items"]; totalRetailNaira: number }>("/api/vouchers", {
        action: "AGENT_SELL", agentId: agent.id,
        productId, quantity: qty,
        ...(priceNum !== null ? { salePriceNaira: priceNum } : {}),
      });
      // AGENT_SELL is the only response in the system carrying full codes —
      // open the receipt so they can be printed / copied / emailed / WhatsApped.
      setReceipt({ items: res.items, totalNaira: res.totalRetailNaira });
      toast.success(`Sale recorded — ${res.items.length} code${res.items.length > 1 ? "s" : ""} · ${naira(res.totalRetailNaira, false)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sale failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{receipt ? "Sale receipt" : "Record retail sale"}</DialogTitle>
        </DialogHeader>
        {receipt ? (
          <SaleSuccessPanel receipt={receipt} onDone={onDone} />
        ) : (
          <>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="sell-product-search">Product</Label>
                {/* Searchable picker (was an unsearchable <Select>): type to
                    filter the agent's in-stock products by name, product code
                    or price; FIFO and stock-detail helper lines below stay. */}
                <SearchableOptionPicker
                  inputId="sell-product-search"
                  ariaLabel="Product in your stock"
                  disabled={busy}
                  value={productId}
                  onValueChange={setProductId}
                  placeholder="Search products — name, code or price…"
                  options={products.map((p) => ({
                    value: p.productId,
                    title: p.product,
                    badge: naira(p.retailNaira, false),
                    detail: `${p.count} in stock`,
                    keywords: `${p.productCode} ${p.count}`,
                  }))}
                />
                {stockError && (
                  <p className="text-xs text-amber-400">
                    Couldn&apos;t load stock — <button type="button" className="underline" onClick={loadStock}>Retry</button>
                  </p>
                )}
                {selected ? (
                  <p className="text-xs text-muted-foreground">
                    {selected.count} unsold code{selected.count === 1 ? "" : "s"} of this product — the oldest are handed over first (FIFO)
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">{stockTotal} unsold code{stockTotal === 1 ? "" : "s"} in total · codes stay masked until sold</p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Quantity to sell {selected ? `(max ${selected.count})` : ""}</Label>
                <Input
                  type="number"
                  value={quantity}
                  onChange={(e) => setQuantity(e.target.value)}
                  min={1}
                  max={selected ? Math.max(1, selected.count) : 1}
                />
                {overStock ? (
                  <p className="text-xs text-red-600">Only {selected?.count} unsold code{selected?.count === 1 ? "" : "s"} of this product in stock.</p>
                ) : selected ? (
                  <p className="text-xs text-muted-foreground">
                    On success, {qty} full code{qty === 1 ? "" : "s"} will be revealed for printing, writing, email or WhatsApp.
                  </p>
                ) : null}
              </div>
              <div className="space-y-1.5">
                <Label>Custom sale price (₦, optional)</Label>
                <Input
                  type="number"
                  value={customPrice}
                  onChange={(e) => setCustomPrice(e.target.value)}
                  placeholder={selected ? `${selected.retailNaira} (plan retail)` : "Plan retail price"}
                  step="0.01"
                  min={0}
                />
                {selected && (selected.minRetailNaira !== null || selected.maxRetailNaira !== null) ? (
                  <p className="text-xs text-muted-foreground">
                    Allowed window for this product: {selected.minRetailNaira !== null ? `min ₦${selected.minRetailNaira}` : "no floor"} · {selected.maxRetailNaira !== null ? `max ₦${selected.maxRetailNaira}` : "no ceiling"} — enforced server-side.
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">Leave blank to sell at the plan retail price.</p>
                )}
                {priceInvalid ? <p className="text-xs text-red-600">Price is outside the allowed window for this product.</p> : null}
              </div>
            </div>
            <ErrorNote message={error} />
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
              <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !productId || overStock || priceInvalid} onClick={submit}>
                {busy ? "Recording..." : `Record sale${selected && qty > 1 ? ` (${qty})` : ""}`}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Agent sales report — HFX-ISP-RPT-001 chapter 3 rendered in the agent portal
 * (UI-UX §5.7 sections). Self-scoped server-side to the session's agent;
 * codes stay masked (BR-041); CSV exports are audit-annotated (BR-040).
 */
type AgentReportData = {
  agent: { code: string; name: string; status: string };
  kpis: { availableStock: number; wholesalePurchasesNaira: number; vouchersSold: number; vouchersRedeemed: number; grossSalesNaira: number; grossMarginNaira: number; sellThroughPct: number; accountStatus: { status: string; purchaseLimitNaira: number; monthlySpendNaira: number; remainingLimitNaira: number } };
  purchases: { rows: { date: string; batch: string; product: string; units: number; unitCostNaira: number; totalCostNaira: number }[]; totals: { units: number; totalCostNaira: number }; truncated: boolean };
  sales: { rows: { date: string; code: string; product: string; batch: string; retailNaira: number; unitMarginNaira: number; buyerAccount: string }[]; totals: { units: number; grossSalesNaira: number }; truncated: boolean };
  stock: { rows: { batch: string; product: string; units: number; unitCostNaira: number; costAtRiskNaira: number; expiresAt: string; ageing: string; expiryRisk: boolean }[]; totals: { units: number; costAtRiskNaira: number }; truncated: boolean };
  redemption: { period: string; soldUnits: number; redeemedUnits: number; redemptionRatePct: number; unredeemedValid: number; expiredBeforeRedemption: number }[];
  revenue: { period: string; unitsSold: number; grossSalesNaira: number; netGrossNaira: number }[];
  margin: { period: string; unitsSold: number; costOfGoodsNaira: number; grossMarginNaira: number; marginPct: number; marginPerUnitNaira: number }[];
  transactions: { at: string; type: string; code: string; product: string; actor: string; note: string }[];
};

function AgentSalesReport({ agent, me }: { agent: AgentData; me: Me }) {
  const [data, setData] = useState<AgentReportData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<"day" | "week" | "month">("day");

  // The report endpoint self-scopes to the session's agent. When a manager
  // (AGENT_MANAGER / SUPER_ADMIN) previews the portal for another agent, pass
  // ?agentId= so the server scopes on their behalf (RBAC re-checked there);
  // real agents always hit their own scope with no parameter.
  const scopeSuffix = me.agentId === agent.id ? "" : `&agentId=${encodeURIComponent(agent.id)}`;

  const load = useCallback(async () => {
    try {
      setErr(null);
      setData(await api<AgentReportData>(`/api/reports/agent?groupBy=${groupBy}${scopeSuffix}`));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Report failed to load");
    }
  }, [groupBy, scopeSuffix]);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  if (err) return <EmptyState title="Sales report unavailable" hint={err} />;
  if (!data) return <Spinner label="Building your sales report..." />;

  const k = data.kpis;
  return (
    <div className="rounded-xl border bg-white shadow-sm">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <SectionTitle><span className="inline-flex items-center gap-1.5"><TrendingUp className="h-3.5 w-3.5 text-emerald-600" /> My sales report (masked codes)</span></SectionTitle>
        <Select value={groupBy} onValueChange={(v) => setGroupBy(v as typeof groupBy)}>
          <SelectTrigger className="ml-auto h-8 w-32 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="day">Per day</SelectItem>
            <SelectItem value="week">Per week</SelectItem>
            <SelectItem value="month">Per month</SelectItem>
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" className="h-8" onClick={() => { window.open(`/api/reports/agent?groupBy=${groupBy}${scopeSuffix}&format=csv&section=sales`, "_blank"); toast.success("Sales export opened (audited)"); }}>
          <Download className="h-3.5 w-3.5" /> Sales CSV
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3 p-4 md:grid-cols-6">
        <StatCard label="Stock in hand" value={k.availableStock} />
        <StatCard label="Purchases (30d)" value={naira(k.wholesalePurchasesNaira, false)} />
        <StatCard label="Units sold" value={k.vouchersSold} accent="text-emerald-700" />
        <StatCard label="Gross sales" value={naira(k.grossSalesNaira, false)} accent="text-emerald-700" />
        <StatCard label="Gross margin" value={naira(k.grossMarginNaira, false)} sub={`exact per-unit snapshots`} accent="text-emerald-700" />
        <StatCard label="Redeemed" value={k.vouchersRedeemed} sub={`sell-through ${k.sellThroughPct}%`} />
      </div>
      <div className="grid gap-4 border-t p-4 lg:grid-cols-2">
        <div>
          <p className="text-xs font-semibold text-slate-700">Purchases (UI-UX 5.7)</p>
          <table className="mt-1.5 w-full text-xs">
            <thead><tr className="text-left text-muted-foreground"><th>Date</th><th>Batch</th><th>Product</th><th className="text-right">Cost</th></tr></thead>
            <tbody>
              {data.purchases.rows.slice(0, 6).map((r, i) => (
                <tr key={i} className="border-t"><td className="py-1">{r.date.slice(0, 10)}</td><td>{r.batch}</td><td>{r.product}</td><td className="text-right tabular-nums">{naira(r.totalCostNaira, false)}</td></tr>
              ))}
              {data.purchases.rows.length === 0 ? <tr><td colSpan={4} className="py-2 text-muted-foreground">No purchases in range</td></tr> : null}
            </tbody>
          </table>
          {data.purchases.truncated ? (
            <p className="mt-1 text-[11px] text-muted-foreground">Showing the {data.purchases.rows.length} most recent purchases — the totals above cover the whole window.</p>
          ) : null}
        </div>
        <div>
          <p className="text-xs font-semibold text-slate-700">Gross margin by {groupBy}</p>
          <table className="mt-1.5 w-full text-xs">
            <thead><tr className="text-left text-muted-foreground"><th>Period</th><th className="text-center">Units</th><th className="text-right">COGS</th><th className="text-right">Margin</th><th className="text-right">%</th></tr></thead>
            <tbody>
              {data.margin.slice(0, 6).map((r) => (
                <tr key={r.period} className="border-t"><td className="py-1">{r.period}</td><td className="text-center">{r.unitsSold}</td><td className="text-right tabular-nums">{naira(r.costOfGoodsNaira, false)}</td><td className="text-right tabular-nums text-emerald-700">{naira(r.grossMarginNaira, false)}</td><td className="text-right">{r.marginPct}%</td></tr>
              ))}
              {data.margin.length === 0 ? <tr><td colSpan={5} className="py-2 text-muted-foreground">No sales in range</td></tr> : null}
            </tbody>
          </table>
        </div>
        <div>
          <p className="text-xs font-semibold text-slate-700">Stock ageing (expiry risk ≤30d flagged)</p>
          <table className="mt-1.5 w-full text-xs">
            <thead><tr className="text-left text-muted-foreground"><th>Batch</th><th>Product</th><th className="text-center">Units</th><th>Ageing</th><th className="text-right">Cost at risk</th></tr></thead>
            <tbody>
              {data.stock.rows.slice(0, 6).map((r, i) => (
                <tr key={i} className={`border-t ${r.expiryRisk ? "bg-amber-50" : ""}`}><td className="py-1">{r.batch}</td><td>{r.product}</td><td className="text-center">{r.units}</td><td>{r.ageing}</td><td className="text-right tabular-nums">{naira(r.costAtRiskNaira, false)}</td></tr>
              ))}
              {data.stock.rows.length === 0 ? <tr><td colSpan={5} className="py-2 text-muted-foreground">No unsold stock</td></tr> : null}
            </tbody>
          </table>
          {data.stock.truncated ? (
            <p className="mt-1 text-[11px] text-muted-foreground">Showing {data.stock.rows.length} of {data.stock.totals.units} unsold codes — soonest expiry first; the totals above cover all stock.</p>
          ) : null}
        </div>
        <div>
          <p className="text-xs font-semibold text-slate-700">Recent transactions</p>
          <ul className="mt-1.5 space-y-1">
            {data.transactions.slice(0, 6).map((t, i) => (
              <li key={i} className="flex items-center justify-between rounded border px-2 py-1 text-[11px]">
                <span className="font-medium">{t.type.replace(/_/g, " ").toLowerCase()}</span>
                <span className="text-muted-foreground">{t.code} · {t.at.slice(0, 10)}</span>
              </li>
            ))}
            {data.transactions.length === 0 ? <li className="text-muted-foreground">No transactions in range</li> : null}
          </ul>
        </div>
      </div>
    </div>
  );
}

/**
 * BR-016 own records: the agent's commission payout statement. The payouts API
 * force-scopes AGENT sessions to their own agent (query params are ignored and
 * internal staff names render as "Heedfx finance"), so this page is the
 * agent-facing mirror of the finance team's settlement ledger.
 */
type PayoutRow = {
  id: string; reference: string; agent: string; amountNaira: number; kind: string;
  periodKey: string | null; status: string; note: string | null; recordedBy: string;
  paidAt: string | null; createdAt: string;
};
type PayoutsData = {
  summary: Record<string, { count: number; naira: number }>;
  truncated: boolean; total: number; payouts: PayoutRow[];
};

function AgentPayouts() {
  const [data, setData] = useState<PayoutsData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api<PayoutsData>("/api/agents/payouts")
      .then((d) => { if (alive) { setData(d); setErr(null); } })
      .catch((e) => { if (alive) setErr(e instanceof Error ? e.message : "Payout history failed to load"); });
    return () => { alive = false; };
  }, []);

  if (err) return <EmptyState title="Payout history unavailable" hint={err} />;
  if (!data) return <Spinner label="Loading payout history..." />;
  if (data.payouts.length === 0) {
    return <EmptyState title="No payouts recorded yet" hint="Commission settlements released by Heedfx finance appear here" />;
  }

  const summaryEntries = Object.entries(data.summary);
  return (
    <div className="rounded-xl border bg-white shadow-sm">
      <div className="border-b px-4 py-3">
        <SectionTitle>
          <span className="inline-flex items-center gap-1.5"><Banknote className="h-3.5 w-3.5 text-emerald-600" /> My payouts — commission settlements</span>
        </SectionTitle>
      </div>
      {summaryEntries.length > 0 ? (
        <div className="grid grid-cols-2 gap-3 border-b bg-slate-50/60 px-4 py-3 sm:grid-cols-4">
          {summaryEntries.map(([status, s]) => (
            <StatCard
              key={status}
              label={status.charAt(0) + status.slice(1).toLowerCase()}
              value={naira(s.naira, false)}
              sub={`${s.count} payout${s.count === 1 ? "" : "s"}`}
              accent={status === "PAID" ? "text-emerald-700" : undefined}
            />
          ))}
        </div>
      ) : null}
      <ul className="divide-y px-4">
        {data.payouts.map((p) => (
          <li key={p.id} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="font-mono text-sm font-semibold text-slate-800">{p.reference}</p>
              <p className="text-xs text-muted-foreground">
                {p.kind.replaceAll("_", " ").toLowerCase()}
                {p.periodKey ? ` · ${p.periodKey}` : ""} · recorded {fmtDate(p.createdAt)} by {p.recordedBy}
                {p.paidAt ? ` · paid ${fmtDate(p.paidAt)}` : ""}
              </p>
              {p.note ? <p className="truncate text-xs text-muted-foreground">{p.note}</p> : null}
            </div>
            <div className="text-right">
              <p className="text-sm font-semibold tabular-nums text-slate-800">{naira(p.amountNaira, false)}</p>
              <div className="mt-0.5"><StatusBadge status={p.status} /></div>
            </div>
          </li>
        ))}
      </ul>
      <div className="border-t px-4 py-2">
        <p className="text-xs text-muted-foreground">
          {data.truncated
            ? `Showing the ${data.payouts.length} most recent of ${data.total} payouts`
            : `${data.total} payout${data.total === 1 ? "" : "s"} on record`}
        </p>
      </div>
    </div>
  );
}
