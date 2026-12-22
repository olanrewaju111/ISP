"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { fmtDateTime } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard, SectionTitle } from "@/components/isp/shared";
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
import { Progress } from "@/components/ui/progress";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import { Gauge, RefreshCcw, Plus } from "lucide-react";

type Data = {
  policies: {
    id: string; code: string; name: string; measure: string; period: string; thresholdGb: number;
    postSpeedKbps: number | null; postAction: string; notifyThresholds: number[]; shared: boolean;
    version: number; status: string; products: number; subscriptions: number; counters: number;
  }[];
  counters: {
    id: string; subscription: string; customer: string; product: string; periodKey: string;
    usedGb: number; thresholdGb: number; pct: number; state: string; notifiedLevels: number[];
    lastEvaluatedAt?: string; fupState: string;
  }[];
  events: { id: string; type: string; detail?: string; at: string }[];
};

export function FupView({ me }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("fup.write");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<Data>("/api/fup"));
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load FUP data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(load, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const restricted = data?.counters.filter((c) => c.state === "RESTRICTED").length ?? 0;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Policies" value={data?.policies.length ?? 0} sub="versioned" />
        <StatCard label="Restricted subscribers" value={restricted} sub="post-threshold enforcement" accent={restricted > 0 ? "text-red-600" : "text-slate-900"} />
        <StatCard label="Active counters" value={data?.counters.length ?? 0} sub="per subscription" />
        <StatCard label="Notify levels" value="50 / 75 / 90 / 100" sub="configurable" />
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Unlimited plans disclose FUP; reduced speed is the default post-threshold action</span>
        {canWrite ? (
          <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> New policy
          </Button>
        ) : null}
      </div>

      {loading ? <Spinner /> : loadError ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load FUP data. Check your connection and try again." />
          <Button variant="outline" onClick={load}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data && data.policies.length > 0 ? data.policies.map((p) => (
              <Card key={p.id} className="shadow-sm">
                <CardContent className="p-4">
                  <div className="flex items-start justify-between">
                    <div>
                      <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800"><Gauge className="h-4 w-4 text-emerald-600" /> {p.name}</p>
                      <p className="text-xs text-muted-foreground">{p.code} · v{p.version}</p>
                    </div>
                    <StatusBadge status={p.status} />
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                    <p><span className="text-muted-foreground">Measure:</span> {p.measure}</p>
                    <p><span className="text-muted-foreground">Period:</span> {p.period}</p>
                    <p><span className="text-muted-foreground">Threshold:</span> {p.thresholdGb} GB</p>
                    <p><span className="text-muted-foreground">Post action:</span> {p.postAction}{p.postSpeedKbps ? ` @ ${(p.postSpeedKbps / 1000).toFixed(0)}Mbps` : ""}</p>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {p.notifyThresholds.map((t) => (
                      <span key={t} className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">{t}%</span>
                    ))}
                    {p.shared ? <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px]">shared</span> : null}
                  </div>
                  <div className="mt-2 border-t pt-2 text-[11px] text-muted-foreground">
                    {p.products} products · {p.subscriptions} subscriptions · {p.counters} counters
                  </div>
                </CardContent>
              </Card>
            )) : <EmptyState title="No FUP policies yet" hint={canWrite ? "Create the first policy with New policy" : undefined} />}
          </div>

          <div className="rounded-xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3">
              <SectionTitle>Live counters (SRS 6.4 lifecycle)</SectionTitle>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Subscriber</TableHead>
                  <TableHead>Period</TableHead>
                  <TableHead className="w-52">Usage</TableHead>
                  <TableHead>Notified</TableHead>
                  <TableHead>FUP state</TableHead>
                  <TableHead>Evaluated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!data?.counters.length ? (
                  <TableRow><TableCell colSpan={6}><EmptyState title="No counters yet" hint="Counters appear when accounting usage is evaluated" /></TableCell></TableRow>
                ) : data.counters.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell>
                      <p className="text-sm">{c.customer}</p>
                      <p className="text-xs text-muted-foreground">{c.subscription} · {c.product}</p>
                    </TableCell>
                    <TableCell className="text-xs">{c.periodKey}</TableCell>
                    <TableCell>
                      <div className="flex items-center justify-between text-xs tabular-nums">
                        <span>{c.usedGb} / {c.thresholdGb} GB</span><span>{c.pct}%</span>
                      </div>
                      <Progress value={c.pct} className="mt-1 h-1.5" />
                    </TableCell>
                    <TableCell className="text-xs">{c.notifiedLevels.join("%, ") || "—"}{c.notifiedLevels.length ? "%" : ""}</TableCell>
                    <TableCell><StatusBadge status={c.state} /></TableCell>
                    <TableCell className="text-xs text-muted-foreground">{c.lastEvaluatedAt ? fmtDateTime(c.lastEvaluatedAt) : "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="rounded-xl border bg-white p-4 shadow-sm">
            <SectionTitle>FUP events (failure logging)</SectionTitle>
            <ul className="mt-2 max-h-56 space-y-1.5 overflow-y-auto">
              {!data?.events.length ? (
                <EmptyState title="No FUP events yet" hint="Run the processors to simulate usage and thresholds" />
              ) : data.events.map((e) => (
                <li key={e.id} className="flex items-start justify-between gap-3 rounded border px-3 py-1.5 text-xs">
                  <div>
                    <span className={`font-medium ${e.type.includes("ENFORCEMENT") ? "text-red-600" : "text-amber-700"}`}>{e.type.replace(/_/g, " ")}</span>
                    <p className="text-muted-foreground">{e.detail}</p>
                  </div>
                  <span className="shrink-0 text-[10px] text-muted-foreground">{fmtDateTime(e.at)}</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      <CreatePolicyDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={() => { load(); setCreateOpen(false); }} />
    </div>
  );
}

function CreatePolicyDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({
    code: "", name: "", measure: "COMBINED", period: "MONTHLY", thresholdGb: "1024",
    postSpeedKbps: "5120", postAction: "THROTTLE", shared: false,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await post("/api/fup", {
        code: form.code, name: form.name, measure: form.measure, period: form.period,
        thresholdGb: Number(form.thresholdGb),
        postSpeedKbps: form.postSpeedKbps ? Number(form.postSpeedKbps) : undefined,
        postAction: form.postAction,
        notifyThresholds: [50, 75, 90, 100],
        shared: form.shared,
      });
      toast.success("FUP policy created v1");
      onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>New FUP policy</DialogTitle></DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5"><Label>Code</Label><Input value={form.code} onChange={(e) => set("code", e.target.value)} placeholder="FUP-SME-FAIR" /></div>
          <div className="space-y-1.5"><Label>Name</Label><Input value={form.name} onChange={(e) => set("name", e.target.value)} /></div>
          <div className="space-y-1.5">
            <Label>Measure</Label>
            <Select value={form.measure} onValueChange={(v) => set("measure", v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="DOWNLOAD">Download only</SelectItem>
                <SelectItem value="UPLOAD">Upload only</SelectItem>
                <SelectItem value="COMBINED">Combined</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Period</Label>
            <Select value={form.period} onValueChange={(v) => set("period", v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="DAILY">Daily</SelectItem>
                <SelectItem value="WEEKLY">Weekly</SelectItem>
                <SelectItem value="MONTHLY">Monthly</SelectItem>
                <SelectItem value="CYCLE">Subscription cycle</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5"><Label>Threshold (GB)</Label><Input type="number" value={form.thresholdGb} onChange={(e) => set("thresholdGb", e.target.value)} /></div>
          <div className="space-y-1.5">
            <Label>Post action</Label>
            <Select value={form.postAction} onValueChange={(v) => set("postAction", v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="THROTTLE">Throttle (recommended)</SelectItem>
                <SelectItem value="BLOCK">Block</SelectItem>
                <SelectItem value="NONE">Notify only</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {form.postAction === "THROTTLE" ? (
            <div className="space-y-1.5"><Label>Throttle speed (kbps)</Label><Input type="number" value={form.postSpeedKbps} onChange={(e) => set("postSpeedKbps", e.target.value)} /></div>
          ) : null}
          <label className="flex items-center gap-2 text-xs sm:col-span-2">
            <input type="checkbox" checked={form.shared} onChange={(e) => set("shared", e.target.checked)} />
            Shared policy across eligible services
          </label>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.code || !form.name} onClick={submit}>
            {busy ? "Creating..." : "Create policy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
