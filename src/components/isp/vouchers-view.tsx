"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { naira, fmtDate, fmtDateTime } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard, SectionTitle } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { SaleSuccessPanel, type SaleReceipt } from "@/components/isp/voucher-receipt";
import { SearchableOptionPicker } from "@/components/isp/searchable-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatVoucherCodeInputWithCaret } from "@/lib/voucher-format";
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
import { Layers, RefreshCcw, TicketCheck, ScanLine, Search } from "lucide-react";

type VoucherRow = {
  id: string; code: string; status: string; product: string; productCode: string;
  agent?: string; agentCode?: string; wholesaleNaira: number; retailNaira: number;
  soldAt?: string; redeemedAt?: string; redeemedBy?: string; expiresAt?: string; createdAt: string;
};
type VouchersData = {
  total: number; page: number; pageSize: number;
  byStatus: Record<string, number>;
  batches: { id: string; batchCode: string; product: string; productCode: string; quantity: number; generated: number; createdBy: string; createdAt: string; note?: string }[];
  vouchers: VoucherRow[];
};

export function VouchersView({ me }: ViewProps) {
  const [data, setData] = useState<VouchersData | null>(null);
  const [status, setStatus] = useState("ALL");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [genOpen, setGenOpen] = useState(false);
  const [sellOpen, setSellOpen] = useState(false);
  const [redeemOpen, setRedeemOpen] = useState(false);
  const [lastBatch, setLastBatch] = useState<{ batchCode: string; preview: string[]; total: number } | null>(null);

  const canGenerate = me.permissions.includes("*") || me.permissions.includes("vouchers.generate");
  const canRedeem = me.permissions.includes("*") || me.permissions.includes("vouchers.redeem");
  // Recording a sale on behalf of an agent is an agent-management action (FR-VCH-009):
  // the API enforces agents.write, so the button must match or it 403s for the operator.
  const canSell = me.permissions.includes("*") || me.permissions.includes("agents.write");

  const load = useCallback(async (opts?: { page?: number }) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(opts?.page ?? page), pageSize: "25" });
      if (status !== "ALL") params.set("status", status);
      if (q) params.set("q", q);
      setData(await api<VouchersData>(`/api/vouchers?${params}`));
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load vouchers");
      toast.error(e instanceof Error ? e.message : "Failed to load vouchers");
    } finally {
      setLoading(false);
    }
  }, [page, q, status]);

  useEffect(() => { load(); }, [load]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const centralAvailable = data?.byStatus["AVAILABLE"] ?? 0;
  const atAgents = (data?.byStatus["PURCHASED"] ?? 0) + (data?.byStatus["SOLD"] ?? 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Central available" value={centralAvailable} sub="unowned inventory" />
        <StatCard label="At agents" value={atAgents} sub="purchased + sold" />
        <StatCard label="Redeemed" value={data?.byStatus["REDEEMED"] ?? 0} sub="activated codes" accent="text-emerald-700" />
        <StatCard label="Reserved" value={data?.byStatus["RESERVED"] ?? 0} />
        <StatCard label="Revoked / expired" value={(data?.byStatus["REVOKED"] ?? 0) + (data?.byStatus["EXPIRED"] ?? 0)} accent="text-red-600" />
        <StatCard label="Total" value={data?.total ?? 0} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} className="pl-8" placeholder="Voucher code..."
            onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); load({ page: 1 }); } }} />
        </div>
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); load({ page: 1 }); }}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All statuses</SelectItem>
            {["AVAILABLE", "RESERVED", "PURCHASED", "SOLD", "REDEEMED", "REVOKED", "EXPIRED"].map((s) => (
              <SelectItem key={s} value={s}>{s}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" onClick={() => load()} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <div className="ml-auto flex gap-2">
          {canRedeem ? (
            <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => setRedeemOpen(true)}>
              <ScanLine className="h-4 w-4" /> Redeem code
            </Button>
          ) : null}
          {canSell ? (
            <Button size="sm" variant="outline" onClick={() => setSellOpen(true)}>
              <TicketCheck className="h-4 w-4" /> Record agent sale
            </Button>
          ) : null}
          {canGenerate ? (
            <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => setGenOpen(true)}>
              <Layers className="h-4 w-4" /> Generate batch
            </Button>
          ) : null}
        </div>
      </div>

      {lastBatch ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
          <SectionTitle>Batch {lastBatch.batchCode} generated — {lastBatch.total} codes</SectionTitle>
          <p className="mt-1 text-xs text-slate-600">Preview: {lastBatch.preview.join(", ")}… codes are unpredictable random tokens and stay masked (last 6 digits hidden) — a full code is revealed only on the sale receipt when that code is sold.</p>
        </div>
      ) : null}

      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Code</TableHead>
              <TableHead>Product</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead className="text-right">Cost / retail</TableHead>
              <TableHead>Timeline</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={6}><Spinner /></TableCell></TableRow>
            ) : loadError ? (
              <TableRow>
                <TableCell colSpan={6}>
                  <div className="flex items-center gap-3">
                    <div className="flex-1"><ErrorNote message={`Couldn't load — ${loadError}`} /></div>
                    <Button size="sm" variant="outline" onClick={() => load()}>Retry</Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : !data?.vouchers.length ? (
              <TableRow><TableCell colSpan={6}><EmptyState title="No vouchers match" /></TableCell></TableRow>
            ) : data.vouchers.map((v) => (
              <TableRow key={v.id}>
                <TableCell><code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs" title="Masked for security — the full code is only revealed on the sale receipt">{v.code}</code></TableCell>
                <TableCell className="text-sm">{v.productCode}</TableCell>
                <TableCell className="text-sm">{v.agent ?? <span className="text-muted-foreground">Central inventory</span>}</TableCell>
                <TableCell className="text-right text-xs tabular-nums">{naira(v.wholesaleNaira, false)} / {naira(v.retailNaira, false)}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {v.soldAt ? `sold ${fmtDate(v.soldAt)}` : v.redeemedAt ? `redeemed ${fmtDate(v.redeemedAt)}` : `generated ${fmtDate(v.createdAt)}`}
                  {v.redeemedBy ? ` · ${v.redeemedBy}` : ""}
                </TableCell>
                <TableCell><StatusBadge status={v.status} /></TableCell>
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

      <GenerateBatchDialog open={genOpen} onClose={() => setGenOpen(false)} onDone={(r) => { setGenOpen(false); setLastBatch(r); load(); }} />
      <AgentSellDialog open={sellOpen} onClose={() => setSellOpen(false)} onDone={() => { setSellOpen(false); load(); }} />
      <RedeemDialog open={redeemOpen} onClose={() => setRedeemOpen(false)} onDone={() => { setRedeemOpen(false); load(); }} />
    </div>
  );
}

function GenerateBatchDialog({ open, onClose, onDone }: {
  open: boolean; onClose: () => void; onDone: (r: { batchCode: string; preview: string[]; total: number }) => void;
}) {
  const [products, setProducts] = useState<{ id: string; label: string }[]>([]);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("100");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [optsError, setOptsError] = useState<string | null>(null);

  const loadOptions = useCallback(() => {
    setOptsError(null);
    api<{ products: any[] }>("/api/products?status=ACTIVE").then((d) =>
      setProducts(d.products.filter((p) => p.wholesaleNaira).map((p) => ({ id: p.id, label: `${p.name} (wholesale ${naira(p.wholesaleNaira, false)})` }))),
    ).catch(() => setOptsError("Couldn't load options"));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadOptions();
  }, [open, loadOptions]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ batchCode: string; codesPreview: string[]; generated: number }>("/api/vouchers", {
        action: "GENERATE_BATCH", productId, quantity: Number(quantity), note,
      });
      onDone({ batchCode: res.batchCode, preview: res.codesPreview, total: res.generated });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Generation failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Generate voucher batch</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Product (must have wholesale price)</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={productId} onValueChange={setProductId}>
              <SelectTrigger><SelectValue placeholder="Select product" /></SelectTrigger>
              <SelectContent>
                {products.map((p) => <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Quantity (max 1000)</Label>
            <Input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} min={1} max={1000} />
          </div>
          <div className="space-y-1.5">
            <Label>Note</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. March channel refill" />
          </div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !productId} onClick={submit}>
            {busy ? "Generating..." : "Generate"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type StockProduct = { productId: string; product: string; productCode: string; count: number; retailNaira: number };

function AgentSellDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [agents, setAgents] = useState<{ id: string; label: string; stock: number }[]>([]);
  const [agentId, setAgentId] = useState("");
  const [products, setProducts] = useState<StockProduct[]>([]);
  const [stockTotal, setStockTotal] = useState(0);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<SaleReceipt | null>(null);
  const [agentsError, setAgentsError] = useState(false);
  const [stockError, setStockError] = useState(false);

  const loadAgents = useCallback(() => {
    setAgentsError(false);
    api<{ agents: any[] }>("/api/agents").then((d) =>
      setAgents(d.agents.filter((a) => a.status === "ACTIVE").map((a) => ({
        id: a.id, label: `${a.businessName} (${a.code})`,
        // live in-stock count across the agent's owned codes (BR-013)
        stock: (a.inventory ?? []).reduce((s: number, i: { quantity?: number }) => s + (i.quantity ?? 0), 0),
      }))),
    ).catch(() => setAgentsError(true));
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setReceipt(null);
    setAgentId("");
    setProductId("");
    setQuantity("1");
    setProducts([]);
    setStockTotal(0);
    loadAgents();
  }, [open, loadAgents]);

  // Same sell-order stock feed the agent portal uses (FR-VCH-009): exact
  // per-product counts for the selected agent (pageSize=1 — only the counts
  // are needed; AGENT_SELL claims oldest-first within the chosen product).
  useEffect(() => {
    if (!open || !agentId) { setProducts([]); setStockTotal(0); return; }
    setStockError(false);
    api<{ total: number; returned: number; products: StockProduct[] }>(`/api/vouchers/inventory?agentId=${agentId}&pageSize=1`)
      .then((d) => { setProducts(d.products ?? []); setStockTotal(d.total); })
      .catch(() => { setProducts([]); setStockTotal(0); setStockError(true); });
  }, [open, agentId]);

  const selected = agents.find((a) => a.id === agentId);
  const product = products.find((p) => p.productId === productId);
  const qty = Math.max(1, Number(quantity) || 1);
  const overStock = !!product && qty > product.count;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ items: SaleReceipt["items"]; totalRetailNaira: number }>("/api/vouchers", {
        action: "AGENT_SELL", agentId,
        productId, quantity: qty,
      });
      // Full codes are only present in this response — open the receipt panel
      // so the buyer can be handed them (print / copy / email / WhatsApp).
      setReceipt({ items: res.items, totalNaira: res.totalRetailNaira });
      toast.success(`Sale recorded — ${res.items.length} code(s) · ${naira(res.totalRetailNaira, false)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sale failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{receipt ? "Sale receipt" : "Record agent retail sale"}</DialogTitle></DialogHeader>
        {receipt ? (
          <SaleSuccessPanel receipt={receipt} onDone={onDone} />
        ) : (
          <>
            <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Agent</Label>
            {agentsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadAgents}>Retry</button>
              </p>
            ) : null}
            <Select value={agentId} onValueChange={(v) => { setAgentId(v); setProductId(""); }}>
              <SelectTrigger><SelectValue placeholder="Select agent" /></SelectTrigger>
              <SelectContent>
                {agents.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
            {selected ? <p className="text-xs text-muted-foreground">{selected.stock} unsold code{selected.stock === 1 ? "" : "s"} in stock (live count)</p> : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="staff-sell-product-search">Product</Label>
            {stockError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={() => setAgentId(agentId)}>Retry</button>
              </p>
            ) : null}
            {/* Searchable picker (was an unsearchable <Select>): filters the
                selected agent's in-stock products by name, code or price.
                Disabled stub until an agent is chosen — same gate as before. */}
            <SearchableOptionPicker
              inputId="staff-sell-product-search"
              ariaLabel="Product in the agent's stock"
              disabled={!agentId || busy}
              disabledPlaceholder={agentId ? "Loading products…" : "Select agent first"}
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
            {product ? (
              <p className="text-xs text-muted-foreground">
                {product.count} unsold code{product.count === 1 ? "" : "s"} of this product — the oldest are handed over first (FIFO)
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">Products load once an agent is selected · codes stay masked until sold</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>Quantity to sell {product ? `(max ${product.count})` : ""}</Label>
            <Input
              type="number"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              min={1}
              max={product ? Math.max(1, product.count) : 1}
            />
            {overStock ? (
              <p className="text-xs text-red-600">Only {product?.count} unsold code{product?.count === 1 ? "" : "s"} of this product in stock.</p>
            ) : product ? (
              <p className="text-xs text-muted-foreground">
                On success, {qty} full code{qty === 1 ? "" : "s"} will be revealed for printing, writing, email or WhatsApp.
              </p>
            ) : null}
          </div>
            </div>
            <ErrorNote message={error} />
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
              <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !agentId || !productId || overStock} onClick={submit}>
                {busy ? "Recording..." : `Record sale${product && qty > 1 ? ` (${qty})` : ""}`}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RedeemDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [services, setServices] = useState<{ id: string; label: string }[]>([]);
  const [code, setCode] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [optsError, setOptsError] = useState<string | null>(null);

  const loadOptions = useCallback(() => {
    setOptsError(null);
    api<{ services: any[] }>("/api/services").then((d) =>
      setServices(d.services.map((s) => ({ id: s.id, label: `${s.customer} — ${s.name} (${s.code})` }))),
    ).catch(() => setOptsError("Couldn't load options"));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadOptions();
  }, [open, loadOptions]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ reference: string; product: string; expiresAt: string }>("/api/vouchers", {
        action: "REDEEM", code: code.trim().toUpperCase(), serviceId,
      });
      toast.success(`${res.product} activated on ${res.reference} — valid until ${fmtDate(res.expiresAt)} (single redemption)`);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Redemption failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Redeem voucher</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Voucher code</Label>
            <Input value={code} onChange={(e) => {
              const input = e.currentTarget;
              const next = formatVoucherCodeInputWithCaret(input.value, input.selectionStart);
              setCode(next.value);
              requestAnimationFrame(() => {
                if (input.isConnected) input.setSelectionRange(next.caret, next.caret);
              });
            }} placeholder="HFXV-XXXX-XXXX-XXXX" />
          </div>
          <div className="space-y-1.5">
            <Label>Target service</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={serviceId} onValueChange={setServiceId}>
              <SelectTrigger><SelectValue placeholder="Select service" /></SelectTrigger>
              <SelectContent className="max-h-64">
                {services.map((s) => <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            A redeemed voucher becomes permanently consumed — concurrent redemption attempts are rejected atomically.
          </p>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !code || !serviceId} onClick={submit}>
            {busy ? "Redeeming..." : "Redeem"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
