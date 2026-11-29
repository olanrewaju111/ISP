"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { naira, fmtDate } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import { SearchableOptionPicker } from "@/components/isp/searchable-picker";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { Plus, RefreshCcw, CheckCircle2, PauseCircle, Store, ShoppingCart, Wallet } from "lucide-react";

type Agent = {
  id: string; code: string; businessName: string; contactName: string; phone: string; email?: string;
  region: string; status: string; commissionRate: number; purchaseLimitNaira: number; monthlySpendNaira: number;
  wallet: { balanceNaira: number; totalFundedNaira: number; totalSpentNaira: number; recentLedger: { reference: string; direction: string; type: string; amountNaira: number; balanceAfterNaira: number; note: string | null; createdAt: string }[] } | null;
  inventory: { product: string; productCode: string; quantity: number; sold: number; costNaira: number }[];
  voucherCount: number; portalUsers: string[]; joinedAt: string;
};

export function AgentsView({ me }: ViewProps) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [buyFor, setBuyFor] = useState<Agent | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [suspendFor, setSuspendFor] = useState<Agent | null>(null);
  const [suspendBusy, setSuspendBusy] = useState(false);
  const [fundFor, setFundFor] = useState<Agent | null>(null);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("agents.write");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setAgents((await api<{ agents: Agent[] }>("/api/agents")).agents);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load agents");
      toast.error(e instanceof Error ? e.message : "Failed to load agents");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const setStatus = async (id: string, status: string, label: string) => {
    try {
      await patch(`/api/agents/${id}`, { status });
      toast.success(label);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  const totalStock = agents?.reduce((a, g) => a + g.inventory.reduce((b, i) => b + i.quantity, 0), 0) ?? 0;
  const totalSpend = agents?.reduce((a, g) => a + g.monthlySpendNaira, 0) ?? 0;
  const agentCols = canWrite ? 8 : 7;

  const runSuspend = async () => {
    if (!suspendFor) return;
    setSuspendBusy(true);
    try {
      await patch(`/api/agents/${suspendFor.id}`, { status: "SUSPENDED" });
      toast.success(`${suspendFor.businessName} suspended`);
      setSuspendFor(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    } finally {
      setSuspendBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatCard label="Agents" value={agents?.length ?? 0} sub={`${agents?.filter((a) => a.status === "ACTIVE").length ?? 0} active`} />
        <StatCard label="Channel stock" value={totalStock} sub="vouchers at agents" />
        <StatCard label="Monthly wholesale spend" value={naira(totalSpend, false)} accent="text-emerald-700" />
        <StatCard label="Prepaid float held" value={naira(agents?.reduce((a, g) => a + (g.wallet?.balanceNaira ?? 0), 0) ?? 0, false)} sub="agent wallet balances" accent="text-emerald-700" />
        <StatCard label="Vouchers transferred" value={agents?.reduce((a, g) => a + g.voucherCount, 0) ?? 0} />
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Wholesale channel — purchase inventory before resale</span>
        {canWrite ? (
          <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> Onboard agent
          </Button>
        ) : null}
      </div>

      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead>Region</TableHead>
              <TableHead>Inventory</TableHead>
              <TableHead className="text-right">Wallet balance</TableHead>
              <TableHead className="text-right">Monthly spend</TableHead>
              <TableHead className="text-right">Limit</TableHead>
              <TableHead>Status</TableHead>
              {canWrite ? <TableHead className="text-right">Actions</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={agentCols}><Spinner /></TableCell></TableRow>
            ) : loadError ? (
              <TableRow>
                <TableCell colSpan={agentCols}>
                  <div className="flex items-center gap-3">
                    <div className="flex-1"><ErrorNote message={`Couldn't load — ${loadError}`} /></div>
                    <Button size="sm" variant="outline" onClick={() => load()}>Retry</Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : !agents?.length ? (
              <TableRow><TableCell colSpan={agentCols}><EmptyState title="No agents onboarded" /></TableCell></TableRow>
            ) : agents.map((a) => (
              <TableRow key={a.id}>
                <TableCell>
                  <p className="font-medium text-slate-800">{a.businessName}</p>
                  <p className="text-xs text-muted-foreground">{a.code} · {a.contactName} · {a.phone}</p>
                  {a.portalUsers.length ? <p className="text-[10px] text-emerald-700">portal: {a.portalUsers.join(", ")}</p> : null}
                </TableCell>
                <TableCell className="text-sm">{a.region}</TableCell>
                <TableCell>
                  {a.inventory.length === 0 ? (
                    <span className="text-xs text-muted-foreground">No stock</span>
                  ) : (
                    <ul className="space-y-0.5">
                      {a.inventory.map((i) => (
                        <li key={i.productCode} className="text-xs">
                          {i.productCode}: <b>{i.quantity}</b> in stock · {i.sold} sold @ {naira(i.costNaira, false)}
                        </li>
                      ))}
                    </ul>
                  )}
                </TableCell>
                <TableCell className="text-right text-sm tabular-nums">
                  <span className={"font-medium " + ((a.wallet?.balanceNaira ?? 0) < 1000 ? "text-amber-600" : "text-slate-800")}>
                    {naira(a.wallet?.balanceNaira ?? 0, false)}
                  </span>
                  {canWrite ? (
                    <button className="ml-2 inline-flex items-center text-[11px] text-emerald-700 underline underline-offset-2 hover:no-underline" onClick={() => setFundFor(a)}>
                      <Wallet className="mr-0.5 h-3 w-3" /> fund
                    </button>
                  ) : null}
                </TableCell>
                <TableCell className="text-right text-sm tabular-nums">{naira(a.monthlySpendNaira, false)}</TableCell>
                <TableCell className="text-right text-sm tabular-nums">{naira(a.purchaseLimitNaira, false)}</TableCell>
                <TableCell><StatusBadge status={a.status} /></TableCell>
                {canWrite ? (
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1.5">
                      {a.status === "PENDING" ? (
                        <Button size="sm" variant="outline" className="h-7 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                          onClick={() => setStatus(a.id, "ACTIVE", `${a.businessName} approved`)}>
                          <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                        </Button>
                      ) : null}
                      {a.status === "ACTIVE" ? (
                        <>
                          <Button size="sm" variant="outline" className="h-7 border-slate-200 text-slate-600"
                            onClick={() => setBuyFor(a)}>
                            <ShoppingCart className="h-3.5 w-3.5" /> Buy stock
                          </Button>
                          <Button size="sm" variant="outline" className="h-7 border-red-200 text-red-600 hover:bg-red-50"
                            onClick={() => setSuspendFor(a)}>
                            <PauseCircle className="h-3.5 w-3.5" /> Suspend
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <CreateAgentDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={() => { load(); setCreateOpen(false); }} />
      <AgentPurchaseDialog agent={buyFor} onClose={() => setBuyFor(null)} onDone={() => { setBuyFor(null); load(); }} />
      <FundWalletDialog agent={fundFor} onClose={() => setFundFor(null)} onDone={() => { setFundFor(null); load(); }} />

      {/* Suspending an agent cuts off their wholesale channel — confirm first */}
      <ConfirmActionDialog
        open={!!suspendFor}
        onOpenChange={(v) => { if (!v) setSuspendFor(null); }}
        title={`Suspend ${suspendFor?.businessName ?? "agent"}?`}
        body="Blocks the agent from purchasing or selling vouchers"
        confirmLabel="Suspend agent"
        destructive
        busy={suspendBusy}
        onConfirm={runSuspend}
      />

      {canWrite ? <PayoutsPanel agents={agents ?? []} onChanged={load} /> : null}
    </div>
  );
}

/**
 * Commission accrual payouts (report §4.4): record what was actually released to an
 * agent against their commission accrual. Permission: agents.write. Accrual is
 * computed in /api/reports/agents; payouts are the settlement ledger.
 */
function PayoutsPanel({ agents, onChanged }: { agents: Agent[]; onChanged: () => void }) {
  const [payouts, setPayouts] = useState<{ id: string; reference: string; agent: string; agentId: string; amountNaira: number; kind: string; periodKey?: string; status: string; note?: string; recordedBy: string; createdAt: string }[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ agentId: "", amountNaira: "", kind: "COMMISSION", note: "" });

  const load = useCallback(async () => {
    try {
      const d = await api<{ payouts: typeof payouts }>("/api/agents/payouts");
      setPayouts(d.payouts);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load payouts");
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const record = async () => {
    setBusy(true);
    try {
      await post("/api/agents/payouts", { agentId: form.agentId, amountNaira: Number(form.amountNaira), kind: form.kind, note: form.note });
      toast.success("Payout recorded (audited — accrual settlement)");
      setOpen(false);
      setForm({ agentId: "", amountNaira: "", kind: "COMMISSION", note: "" });
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Record failed");
    } finally {
      setBusy(false);
    }
  };

  const markPaid = async (payoutId: string) => {
    try {
      await patch("/api/agents/payouts", { payoutId, action: "MARK_PAID" });
      toast.success("Payout marked PAID");
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  };

  return (
    <div className="rounded-xl border bg-white shadow-sm">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <span className="text-sm font-semibold text-slate-800">Agent commission payouts</span>
        <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => setOpen(true)} disabled={agents.length === 0}>
          <Plus className="h-3.5 w-3.5" /> Record payout
        </Button>
      </div>
      {payouts.length === 0 ? (
        <EmptyState title="No payouts recorded" hint="Commission accruals are computed in the Reports → Agent league view" />
      ) : (
        <ul className="divide-y">
          {payouts.slice(0, 10).map((p) => (
            <li key={p.id} className="flex items-center justify-between px-4 py-2.5">
              <div>
                <p className="text-sm font-medium">{p.reference} — {p.agent}</p>
                <p className="text-xs text-muted-foreground">{p.kind.toLowerCase().replace(/_/g, " ")} · {p.periodKey ?? ""} · by {p.recordedBy}{p.note ? ` · ${p.note}` : ""}</p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold tabular-nums">{naira(p.amountNaira, false)}</span>
                {p.status === "RECORDED" ? (
                  <Button size="sm" variant="outline" className="h-7" onClick={() => markPaid(p.id)}>Mark paid</Button>
                ) : <StatusBadge status={p.status} />}
              </div>
            </li>
          ))}
        </ul>
      )}
      {payouts.length > 10 ? (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">Showing latest 10 of {payouts.length} payouts</p>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Record agent payout</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>Agent</Label>
              <Select value={form.agentId} onValueChange={(v) => setForm((f) => ({ ...f, agentId: v }))}>
                <SelectTrigger><SelectValue placeholder="Select agent" /></SelectTrigger>
                <SelectContent>
                  {agents.map((a) => <SelectItem key={a.id} value={a.id}>{a.code} — {a.businessName}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Amount (₦)</Label>
              <Input type="number" value={form.amountNaira} onChange={(e) => setForm((f) => ({ ...f, amountNaira: e.target.value }))} />
            </div>
            <div>
              <Label>Kind</Label>
              <Select value={form.kind} onValueChange={(v) => setForm((f) => ({ ...f, kind: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="COMMISSION">Commission (margin share)</SelectItem>
                  <SelectItem value="WHOLESALE_SETTLEMENT">Wholesale settlement</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Note</Label>
              <Input value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.agentId || !form.amountNaira} onClick={record}>Record</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CreateAgentDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({ businessName: "", contactName: "", phone: "", email: "", region: "", purchaseLimitNaira: "5000000" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await post("/api/agents", { ...form, purchaseLimitNaira: Number(form.purchaseLimitNaira) });
      toast.success("Agent onboarded with PENDING status");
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
        <DialogHeader><DialogTitle>Onboard agent</DialogTitle></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5"><Label>Business name</Label><Input value={form.businessName} onChange={(e) => set("businessName", e.target.value)} /></div>
          <div className="space-y-1.5"><Label>Contact person</Label><Input value={form.contactName} onChange={(e) => set("contactName", e.target.value)} /></div>
          <div className="space-y-1.5"><Label>Phone</Label><Input value={form.phone} onChange={(e) => set("phone", e.target.value)} /></div>
          <div className="space-y-1.5"><Label>Email</Label><Input value={form.email} onChange={(e) => set("email", e.target.value)} /></div>
          <div className="space-y-1.5"><Label>Region</Label><Input value={form.region} onChange={(e) => set("region", e.target.value)} placeholder="e.g. Ikorodu" /></div>
          <div className="space-y-1.5"><Label>Monthly purchase limit (₦)</Label><Input type="number" value={form.purchaseLimitNaira} onChange={(e) => set("purchaseLimitNaira", e.target.value)} /></div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.businessName || !form.contactName || !form.phone} onClick={submit}>
            {busy ? "Creating..." : "Onboard"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Stage 3 A1: record agent wallet funding against a bank transfer / provider
 * reference (review theme A decision 1 — prepaid, no credit terms). The credit
 * lands on the append-only AGENT_FUNDING ledger with duplicate-reference
 * protection, so re-submitting the same bank reference cannot double-credit.
 */
function FundWalletDialog({ agent, onClose, onDone }: { agent: Agent | null; onClose: () => void; onDone: () => void }) {
  const [amountNaira, setAmountNaira] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (agent) { setAmountNaira(""); setReference(""); setNote(""); setError(null); }
  }, [agent]);

  if (!agent) return null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ reference: string; balanceAfterNaira: number }>("/api/agents", {
        action: "FUND_AGENT_WALLET", agentId: agent.id,
        amountNaira: Number(amountNaira),
        reference: reference.trim() || undefined,
        note: note.trim() || undefined,
      });
      toast.success(`${agent.businessName} wallet funded — balance ${naira(res.balanceAfterNaira, false)} (ref ${res.reference})`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Funding failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!agent} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Record wallet funding — {agent.businessName}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            Current balance <b>{naira(agent.wallet?.balanceNaira ?? 0, false)}</b> · funded to date {naira(agent.wallet?.totalFundedNaira ?? 0, false)} · spent {naira(agent.wallet?.totalSpentNaira ?? 0, false)}
          </p>
          <div className="space-y-1.5">
            <Label>Amount (₦)</Label>
            <Input type="number" value={amountNaira} onChange={(e) => setAmountNaira(e.target.value)} min={1} />
          </div>
          <div className="space-y-1.5">
            <Label>Bank / provider reference (optional — duplicate-proof)</Label>
            <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. TRF-20261119-000123" />
          </div>
          <div className="space-y-1.5">
            <Label>Note (optional)</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. November float top-up" />
          </div>
          <p className="text-xs text-muted-foreground">Purchases debit this wallet atomically with the inventory transfer — an unfunded wallet cannot buy stock (no credit terms in v1).</p>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !amountNaira || Number(amountNaira) <= 0} onClick={submit}>
            {busy ? "Recording..." : "Record funding"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AgentPurchaseDialog({ agent, onClose, onDone }: { agent: Agent | null; onClose: () => void; onDone: () => void }) {
  const [products, setProducts] = useState<{ id: string; name: string; wholesaleNaira: number }[]>([]);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("50");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [optsError, setOptsError] = useState<string | null>(null);
  const [optsLoaded, setOptsLoaded] = useState(false);

  const loadOptions = useCallback(() => {
    if (!agent) return;
    setOptsError(null);
    setOptsLoaded(false);
    // Same dedicated rail the agent portal uses — one source of truth for what
    // AGENT_PURCHASE accepts, instead of re-deriving options from the catalogue.
    api<{ products: { id: string; name: string; wholesaleNaira: number }[] }>("/api/vouchers/purchase-options").then((d) => {
      setProducts(d.products.map((p) => ({ id: p.id, name: p.name, wholesaleNaira: p.wholesaleNaira })));
      setOptsLoaded(true);
    }).catch(() => setOptsError("Couldn't load options"));
  }, [agent]);

  useEffect(() => {
    loadOptions();
  }, [loadOptions]);

  if (!agent) return null;
  const selected = products.find((p) => p.id === productId);
  const estCost = selected && quantity ? selected.wholesaleNaira * Number(quantity) : 0;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ transferred: number; totalCostNaira: number; remainingLimitNaira: number }>("/api/vouchers", {
        action: "AGENT_PURCHASE", agentId: agent.id, productId, quantity: Number(quantity),
      });
      toast.success(`Transferred ${res.transferred} vouchers · cost ${naira(res.totalCostNaira, false)} · remaining monthly limit ${naira(res.remainingLimitNaira, false)}`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Purchase failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!agent} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Wholesale purchase — {agent.businessName}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="staff-purchase-product-search">Product</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            {!optsError && optsLoaded && products.length === 0 ? (
              <p className="text-xs text-muted-foreground">No voucher-eligible plans — set a wholesale price on at least one ACTIVE plan under Products.</p>
            ) : null}
            {/* Searchable picker (was an unsearchable <Select>): same §38
                pattern the agent portal's wholesale dialog uses — one picker,
                both surfaces. */}
            <SearchableOptionPicker
              inputId="staff-purchase-product-search"
              ariaLabel="Voucher-eligible product"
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
          </div>
          <div className="space-y-1.5">
            <Label>Quantity</Label>
            <Input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} min={1} max={500} />
          </div>
          {estCost > 0 ? (
            <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
              Estimated cost <b>{naira(estCost, false)}</b> · monthly limit {naira(agent.purchaseLimitNaira, false)} (used {naira(agent.monthlySpendNaira, false)})
            </p>
          ) : null}
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !productId} onClick={submit}>
            {busy ? "Transferring..." : "Purchase (atomic transfer)"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
