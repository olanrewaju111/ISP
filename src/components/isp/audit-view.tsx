"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { fmtDateTime } from "@/lib/format";
import { Spinner, EmptyState, StatCard, SectionTitle, ErrorNote } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { RefreshCcw, ScrollText, Search } from "lucide-react";

type LogRow = {
  id: string; actorType: string; actorName: string; action: string;
  entityType: string; entityId: string; before: any; after: any;
  source: string; correlationId?: string; createdAt: string;
};
type Data = { total: number; page: number; entities: { type: string; count: number }[]; logs: LogRow[] };

export function AuditView({ me }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [q, setQ] = useState("");
  const [entity, setEntity] = useState("ALL");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detail, setDetail] = useState<LogRow | null>(null);

  const load = useCallback(async (opts?: { page?: number }) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(opts?.page ?? page) });
      if (q) params.set("q", q);
      if (entity !== "ALL") params.set("entity", entity);
      setData(await api<Data>(`/api/audit?${params}`));
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load audit trail");
      toast.error(e instanceof Error ? e.message : "Failed to load audit trail");
    } finally {
      setLoading(false);
    }
  }, [page, q, entity]);

  useEffect(() => { load(); }, [load]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / 30)) : 1;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Audit entries" value={data?.total ?? 0} sub="append-only" />
        <StatCard label="Entity types" value={data?.entities.length ?? 0} />
        <StatCard label="Actor types" value={new Set(data?.logs.map((l) => l.actorType)).size ?? 0} />
        <StatCard label="Correlated runs" value={new Set(data?.logs.filter((l) => l.correlationId).map((l) => l.correlationId)).size ?? 0} sub="processor traces" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} className="pl-8" placeholder="Actor, action, entity id..."
            onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); load({ page: 1 }); } }} />
        </div>
        <Select value={entity} onValueChange={(v) => { setEntity(v); setPage(1); load({ page: 1 }); }}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All entity types</SelectItem>
            {data?.entities.map((e) => <SelectItem key={e.type} value={e.type}>{e.type} ({e.count})</SelectItem>)}
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" onClick={() => load()} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="ml-auto text-xs text-muted-foreground">{data?.total ?? 0} entries</span>
      </div>

      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Actor</TableHead><TableHead>Action</TableHead>
              <TableHead>Entity</TableHead><TableHead>Source</TableHead>
              <TableHead>When</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={5}><Spinner /></TableCell></TableRow>
            ) : loadError ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <div className="flex items-center gap-3">
                    <div className="flex-1"><ErrorNote message={`Couldn't load — ${loadError}`} /></div>
                    <Button size="sm" variant="outline" onClick={() => load()}>Retry</Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : !data?.logs.length ? (
              <TableRow><TableCell colSpan={5}><EmptyState title="No audit entries" /></TableCell></TableRow>
            ) : data.logs.map((l) => (
              <TableRow key={l.id} className="cursor-pointer hover:bg-slate-50"
                tabIndex={0}
                aria-label={`Open audit entry ${l.action}`}
                onClick={() => setDetail(l)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setDetail(l); } }}>
                <TableCell>
                  <p className="text-sm font-medium text-slate-800">{l.actorName}</p>
                  <Badge variant="outline" className="mt-0.5 bg-slate-50 text-[10px]">{l.actorType}</Badge>
                </TableCell>
                <TableCell>
                  <p className="flex items-center gap-1.5 text-sm"><ScrollText className="h-3.5 w-3.5 text-slate-400" /> {l.action}</p>
                </TableCell>
                <TableCell>
                  <p className="text-sm">{l.entityType}</p>
                  <p className="font-mono text-[10px] text-muted-foreground">{l.entityId.slice(0, 20)}{l.entityId.length > 20 ? "…" : ""}</p>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{l.source}{l.correlationId ? ` · ${l.correlationId.slice(0, 14)}…` : ""}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{fmtDateTime(l.createdAt)}</TableCell>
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

      <Dialog open={!!detail} onOpenChange={(v) => { if (!v) setDetail(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{detail?.action}</DialogTitle>
          </DialogHeader>
          {detail ? (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded border p-2"><p className="text-muted-foreground">Actor</p><p className="font-medium">{detail.actorName} ({detail.actorType})</p></div>
                <div className="rounded border p-2"><p className="text-muted-foreground">When</p><p className="font-medium">{fmtDateTime(detail.createdAt)}</p></div>
                <div className="rounded border p-2"><p className="text-muted-foreground">Entity</p><p className="font-medium font-mono">{detail.entityType} / {detail.entityId.slice(0, 18)}…</p></div>
                <div className="rounded border p-2"><p className="text-muted-foreground">Source</p><p className="font-medium">{detail.source}</p></div>
              </div>
              {detail.before ? (
                <div>
                  <SectionTitle>Before</SectionTitle>
                  <pre className="mt-1 max-h-40 overflow-auto rounded bg-slate-50 p-2 font-mono text-[10px]">{JSON.stringify(detail.before, null, 2)}</pre>
                </div>
              ) : null}
              {detail.after ? (
                <div>
                  <SectionTitle>After</SectionTitle>
                  <pre className="mt-1 max-h-40 overflow-auto rounded bg-slate-50 p-2 font-mono text-[10px]">{JSON.stringify(detail.after, null, 2)}</pre>
                </div>
              ) : null}
              {detail.correlationId ? <p className="text-muted-foreground">Correlation: <span className="font-mono">{detail.correlationId}</span></p> : null}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
