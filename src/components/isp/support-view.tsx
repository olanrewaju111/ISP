"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { fmtDateTime, timeAgo } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { Plus, RefreshCcw, Send, ArrowUp, CheckCircle2 } from "lucide-react";

type TicketRow = {
  id: string; reference: string; subject: string; category: string; priority: string; status: string;
  customer?: string; assignedTo?: string; messages: number; createdAt: string; slaDueAt?: string; resolvedAt?: string;
};
type TicketDetail = {
  ticket: TicketRow & { assignedToId?: string | null; account?: any; assignedTo?: any; messages: { id: string; authorType: string; authorName: string; body: string; internal: boolean; createdAt: string }[] };
};

/** SLA countdown from slaDueAt — human form; past due renders "Breached". */
function slaInfo(due?: string): { label: string; breached: boolean } {
  if (!due) return { label: "—", breached: false };
  const ms = new Date(due).getTime() - Date.now();
  if (ms <= 0) return { label: "Breached", breached: true };
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return { label: `${mins}m left`, breached: false };
  const hours = Math.floor(mins / 60);
  if (hours < 48) return { label: `${hours}h left`, breached: false };
  return { label: `${Math.floor(hours / 24)}d left`, breached: false };
}

export function SupportView({ me }: ViewProps) {
  const [tickets, setTickets] = useState<TicketRow[] | null>(null);
  const [staff, setStaff] = useState<{ id: string; name: string; roleCode: string }[]>([]);
  const [status, setStatus] = useState("ALL");
  const [priority, setPriority] = useState("ALL");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("support.write");
  const canAssign = canWrite && (me.permissions.includes("support.assign") || me.permissions.includes("*") || me.role === "SUPPORT_MANAGER");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (status !== "ALL") params.set("status", status);
      if (priority !== "ALL") params.set("priority", priority);
      const d = await api<{ tickets: TicketRow[]; staff: { id: string; name: string; roleCode: string }[] }>(`/api/support?${params}`);
      setTickets(d.tickets);
      setStaff(d.staff);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load tickets");
      toast.error(e instanceof Error ? e.message : "Failed to load tickets");
    } finally {
      setLoading(false);
    }
  }, [status, priority]);

  useEffect(() => { load(); }, [load]);

  const openDetail = async (id: string) => {
    // Keep the id anchor so a failed fetch can retry in place — the sheet stays open.
    setDetailId(id);
    setDetailLoading(true);
    setDetailError(false);
    try {
      setDetail(await api<TicketDetail>(`/api/support/${id}`));
      setDetailError(false);
    } catch (e) {
      setDetailError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load ticket");
    } finally {
      setDetailLoading(false);
    }
  };

  // Returns success so the reply box only clears the textarea when the reply
  // actually landed — a failed reply must keep the operator's text.
  const act = async (id: string, body: Record<string, unknown>, label: string): Promise<boolean> => {
    try {
      await patch(`/api/support/${id}`, body);
      toast.success(label);
      await load();
      await openDetail(id);
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
      return false;
    }
  };

  const open = tickets?.filter((t) => ["OPEN", "IN_PROGRESS", "ESCALATED"].includes(t.status)).length ?? 0;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Open queue" value={open} sub="open + in progress + escalated" accent={open > 0 ? "text-amber-600" : "text-slate-900"} />
        <StatCard label="Escalated" value={tickets?.filter((t) => t.status === "ESCALATED").length ?? 0} accent="text-red-600" />
        <StatCard label="Resolved (all time)" value={tickets?.filter((t) => t.status === "RESOLVED").length ?? 0} />
        <StatCard label="Urgent / high" value={tickets?.filter((t) => ["URGENT", "HIGH"].includes(t.priority) && !["RESOLVED", "CLOSED"].includes(t.status)).length ?? 0} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All statuses</SelectItem>
            {["OPEN", "IN_PROGRESS", "ESCALATED", "RESOLVED", "CLOSED"].map((s) => <SelectItem key={s} value={s}>{s.replace(/_/g, " ")}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={priority} onValueChange={setPriority}>
          <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All priorities</SelectItem>
            {["URGENT", "HIGH", "MEDIUM", "LOW"].map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        {canWrite ? (
          <Button size="sm" className="ml-auto bg-emerald-600 hover:bg-emerald-700" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> New ticket
          </Button>
        ) : null}
      </div>

      <div className="rounded-xl border bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Ticket</TableHead><TableHead>Customer</TableHead>
              <TableHead>Priority</TableHead><TableHead>Assigned</TableHead>
              <TableHead>Age</TableHead><TableHead>SLA</TableHead><TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={7}><Spinner /></TableCell></TableRow>
            ) : loadError ? (
              <TableRow>
                <TableCell colSpan={7}>
                  <div className="flex items-center gap-3">
                    <div className="flex-1"><ErrorNote message={`Couldn't load the queue — ${loadError}`} /></div>
                    <Button size="sm" variant="outline" onClick={() => load()}>Retry</Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : !tickets?.length ? (
              <TableRow><TableCell colSpan={7}><EmptyState title="Queue is clear" /></TableCell></TableRow>
            ) : tickets.map((t) => {
              const sla = slaInfo(t.slaDueAt);
              return (
              <TableRow key={t.id} className="cursor-pointer hover:bg-slate-50"
                tabIndex={0}
                aria-label={`Open ticket ${t.reference}`}
                onClick={() => openDetail(t.id)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(t.id); } }}>
                <TableCell>
                  <p className="font-medium text-slate-800">{t.subject}</p>
                  <p className="text-xs text-muted-foreground">{t.reference} · {t.category} · {t.messages} msg</p>
                </TableCell>
                <TableCell className="text-sm">{t.customer ?? <span className="text-muted-foreground">Agent enquiry</span>}</TableCell>
                <TableCell><StatusBadge status={t.priority} /></TableCell>
                <TableCell className="text-sm">{t.assignedTo ?? <span className="text-muted-foreground">Unassigned</span>}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{timeAgo(t.createdAt)}</TableCell>
                <TableCell>
                  {t.slaDueAt ? (
                    <span className={`text-xs font-medium ${sla.breached ? "text-red-600" : "text-muted-foreground"}`}>{sla.label}</span>
                  ) : <span className="text-xs text-muted-foreground">—</span>}
                </TableCell>
                <TableCell><StatusBadge status={t.status} /></TableCell>
              </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <CreateTicketDialog open={createOpen} onClose={() => setCreateOpen(false)} onDone={() => { setCreateOpen(false); load(); }} />

      <Sheet open={!!detail || detailLoading || detailError} onOpenChange={(v) => { if (!v) { setDetail(null); setDetailError(false); setDetailId(null); } }}>
        <SheetContent className="w-full overflow-y-auto p-0 sm:max-w-xl">
          {detailError ? (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="text-base">Ticket detail</SheetTitle>
              </SheetHeader>
              <div className="space-y-3 px-5 py-4">
                <ErrorNote message="Couldn't load the details — check your connection and try again." />
                <Button variant="outline" disabled={detailLoading} onClick={() => detailId && openDetail(detailId)}>
                  {detailLoading ? "Retrying..." : "Retry"}
                </Button>
              </div>
            </>
          ) : detailLoading || !detail ? (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="text-base">Loading ticket...</SheetTitle>
              </SheetHeader>
              <div className="px-5 py-4"><Spinner /></div>
            </>
          ) : (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <SheetTitle className="flex items-center justify-between gap-2 text-base">
                  <span>{detail.ticket.subject}</span>
                  <span className="flex items-center gap-1.5">
                    {detail.ticket.slaDueAt ? (() => {
                      const sla = slaInfo(detail.ticket.slaDueAt);
                      return (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${sla.breached ? "bg-red-50 text-red-600" : "bg-slate-100 text-slate-600"}`}
                          title={`SLA due ${fmtDateTime(detail.ticket.slaDueAt)}`}
                        >
                          SLA {sla.label}
                        </span>
                      );
                    })() : null}
                    <StatusBadge status={detail.ticket.priority} /><StatusBadge status={detail.ticket.status} />
                  </span>
                </SheetTitle>
                <p className="text-xs text-muted-foreground">
                  {detail.ticket.reference} · {detail.ticket.category} · {detail.ticket.customer ?? "Agent enquiry"} · assigned {detail.ticket.assignedTo ?? "nobody"}
                </p>
              </SheetHeader>
              <div className="space-y-3 px-5 py-4">
                <div className="space-y-2">
                  {detail.ticket.messages.map((m) => (
                    <div key={m.id} className={`rounded-lg border p-3 text-xs ${m.internal ? "border-amber-200 bg-amber-50" : m.authorType === "CUSTOMER" ? "border-slate-200 bg-white" : "border-emerald-200 bg-emerald-50/50"}`}>
                      <div className="flex items-center justify-between">
                        <p className="font-medium text-slate-700">
                          {m.authorName}
                          {m.authorType === "SYSTEM" ? " (system)" : ""}
                          {m.internal ? <span className="ml-1.5 rounded bg-amber-200 px-1 text-[10px] text-amber-800">internal note</span> : null}
                        </p>
                        <p className="text-[10px] text-muted-foreground">{fmtDateTime(m.createdAt)}</p>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap text-slate-600">{m.body}</p>
                    </div>
                  ))}
                </div>

                {canWrite && !["RESOLVED", "CLOSED"].includes(detail.ticket.status) ? (
                  <ReplyBox
                    onSend={async (body, internal) => await act(detail.ticket.id, { action: "REPLY", body, internal }, "Reply posted")}
                    canAssign={canAssign}
                    staff={staff}
                    currentAssignee={detail.ticket.assignedToId ?? null}
                    onAssign={(id) => act(detail.ticket.id, { action: "ASSIGN", assignedToId: id }, "Ticket assigned")}
                    onEscalate={(note) => act(detail.ticket.id, { action: "ESCALATE", note }, "Ticket escalated")}
                    onResolve={() => act(detail.ticket.id, { action: "RESOLVE" }, "Ticket resolved")}
                    id={detail.ticket.id}
                  />
                ) : null}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function ReplyBox({ onSend, canAssign, staff, currentAssignee, onAssign, onEscalate, onResolve, id }: {
  onSend: (body: string, internal: boolean) => Promise<boolean>;
  canAssign: boolean; staff: { id: string; name: string; roleCode: string }[];
  currentAssignee: string | null;
  onAssign: (id: string) => Promise<boolean>;
  onEscalate: (note?: string) => Promise<boolean>;
  onResolve: () => Promise<boolean>;
  id: string;
}) {
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [escOpen, setEscOpen] = useState(false);
  const [escNote, setEscNote] = useState("");

  // Clear the textarea ONLY when the send succeeded; on failure the text stays
  // and an ErrorNote tells the operator it was not sent.
  const send = async () => {
    if (!body.trim()) return;
    setBusy(true);
    setReplyError(null);
    const ok = await onSend(body.trim(), internal).catch(() => false);
    if (ok) {
      setBody("");
    } else {
      setReplyError("Reply failed — not sent, try again");
    }
    setBusy(false);
  };

  return (
    <div className="rounded-lg border bg-white p-3">
      <Textarea rows={3} value={body} onChange={(e) => { setBody(e.target.value); if (replyError) setReplyError(null); }} placeholder="Write a reply to the customer, or an internal note..." />
      <ErrorNote message={replyError} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Checkbox checked={internal} onCheckedChange={(v) => setInternal(!!v)} /> Internal note (not visible to customer)
        </label>
        <div className="ml-auto flex gap-2">
          {canAssign ? (
            <>
              <Select onValueChange={(v) => onAssign(v)}>
                <SelectTrigger className="h-8 w-36 text-xs"><SelectValue placeholder="Assign to..." /></SelectTrigger>
                <SelectContent>
                  {staff.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button size="sm" variant="outline" className="h-8 border-red-200 text-red-600 hover:bg-red-50" onClick={() => setEscOpen(true)}>
                <ArrowUp className="h-3.5 w-3.5" /> Escalate
              </Button>
            </>
          ) : null}
          <Button size="sm" variant="outline" className="h-8 border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={onResolve}>
            <CheckCircle2 className="h-3.5 w-3.5" /> Resolve
          </Button>
          <Button size="sm" className="h-8 bg-emerald-600 hover:bg-emerald-700" disabled={busy || !body.trim()} onClick={send}>
            <Send className="h-3.5 w-3.5" /> Send
          </Button>
        </div>
      </div>
      <Dialog open={escOpen} onOpenChange={setEscOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Escalate ticket</DialogTitle></DialogHeader>
          <Input value={escNote} onChange={(e) => setEscNote(e.target.value)} placeholder="Escalation reason..." />
          <DialogFooter>
            <Button variant="outline" onClick={() => setEscOpen(false)}>Cancel</Button>
            <Button className="bg-red-600 hover:bg-red-700" disabled={busy} onClick={async () => { await onEscalate(escNote || undefined); setEscOpen(false); setEscNote(""); }}>
              Escalate
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CreateTicketDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [form, setForm] = useState({ accountId: "", subject: "", category: "CONNECTIVITY", priority: "MEDIUM", body: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [optsError, setOptsError] = useState<string | null>(null);

  const loadOptions = useCallback(() => {
    setOptsError(null);
    api<{ customers: any[] }>("/api/customers?pageSize=100").then((d) =>
      setAccounts(d.customers.filter((c) => c.accountId).map((c) => ({ id: c.accountId!, label: `${c.name} (${c.accountNumber})` }))),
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
      await post("/api/support", { ...form, accountId: form.accountId || undefined });
      toast.success("Ticket created with SLA clock");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>New ticket</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Customer (optional)</Label>
            {optsError ? (
              <p className="text-xs text-red-600">
                Couldn&apos;t load options —{" "}
                <button type="button" className="font-medium underline underline-offset-2 hover:no-underline" onClick={loadOptions}>Retry</button>
              </p>
            ) : null}
            <Select value={form.accountId} onValueChange={(v) => setForm((f) => ({ ...f, accountId: v }))}>
              <SelectTrigger><SelectValue placeholder="Select customer" /></SelectTrigger>
              <SelectContent className="max-h-52">
                {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5"><Label>Subject</Label><Input value={form.subject} onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))} /></div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Category</Label>
              <Select value={form.category} onValueChange={(v) => setForm((f) => ({ ...f, category: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {["CONNECTIVITY", "BILLING", "ACCOUNT", "INSTALLATION", "COMPLAINT", "OTHER"].map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Priority</Label>
              <Select value={form.priority} onValueChange={(v) => setForm((f) => ({ ...f, priority: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {["LOW", "MEDIUM", "HIGH", "URGENT"].map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1.5"><Label>First message</Label><Textarea rows={3} value={form.body} onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))} /></div>
        </div>
        <ErrorNote message={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.subject} onClick={submit}>
            {busy ? "Creating..." : "Create ticket"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
