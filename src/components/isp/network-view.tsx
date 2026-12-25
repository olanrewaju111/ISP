"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { fmtDateTime, gb } from "@/lib/format";
import { StatusBadge, Spinner, EmptyState, ErrorNote, StatCard, SectionTitle } from "@/components/isp/shared";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import { isValidCoaPort } from "@/lib/nas-validation";
import { RefreshCcw, Server, Activity, Wifi, ShieldCheck, Signal, Plus } from "lucide-react";

type Data = {
  interimIntervalSec: number;
  devices: {
    id: string; code: string; name: string; vendor: string; model?: string; softwareVersion?: string;
    ipAddress: string; hotspotAddress?: string | null; site: string; status: string; capabilities: any; interimIntervalSec: number;
    apiBaseUri?: string | null; apiUsername?: string | null; coaPort: number; apiConfigured: boolean; coaConfigured: boolean;
    lastSeenAt?: string; managementLastSeenAt?: string | null;
    managementLastAttemptAt?: string | null;
    managementLastAttemptResult?: "PENDING" | "REACHABLE" | "UNREACHABLE" | "NOT_CONFIGURED" | null;
    services: number; activeSessions: number; policies: number;
  }[];
  policies: { id: string; name: string; nas?: string; productCode?: string; downloadKbps: number; uploadKbps: number; priority: number; status: string }[];
  sessions: {
    id: string; sessionKey: string; username: string; framedIp?: string; customer?: string;
    product?: string; subscription?: string; service: string; nas: string; site: string;
    startedAt: string; lastUpdateAt?: string; sessionTimeSec: number; downGb: number; upGb: number;
  }[];
  accounting: {
    id: string; eventType: string; acctUniqueId: string; session: string; username: string;
    subscription?: string; downMb: number; upMb: number; sessionTimeSec: number;
    reportedAt: string; anomaly?: string; correlationId?: string | null;
  }[];
  enforcement: {
    id: string; operation: string; adapter: string; status: string; subscription?: string; nas?: string;
    detail?: string; at: string; correlationId?: string | null; durationMs?: number | null; attempts: number;
  }[];
};

export function NetworkView({ me, runProcessors }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [ticking, setTicking] = useState(false);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const [deviceEditId, setDeviceEditId] = useState<string | null>(null);
  const [clearApiSecret, setClearApiSecret] = useState(false);
  const [clearCoaSecret, setClearCoaSecret] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deviceForm, setDeviceForm] = useState({ code: "", name: "", vendor: "MIKROTIK", model: "", ipAddress: "", hotspotAddress: "", site: "", status: "OFFLINE", apiBaseUri: "", apiUsername: "", apiSecret: "", coaPort: "3799", coaSecret: "" });
  const [policyForm, setPolicyForm] = useState({ name: "", productCode: "", nasDeviceId: "", downloadKbps: "", uploadKbps: "", priority: "0" });

  const canWrite = me.permissions.includes("*") || me.permissions.includes("network.write");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<Data>("/api/network"));
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load network data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(load, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const tick = async () => {
    setTicking(true);
    try {
      await runProcessors();
      await load();
    } finally {
      setTicking(false);
    }
  };

  const openEditDevice = (device: Data["devices"][number]) => {
    setDeviceEditId(device.id);
    setClearApiSecret(false);
    setClearCoaSecret(false);
    setDeviceForm({
      code: device.code,
      name: device.name,
      vendor: device.vendor,
      model: device.model ?? "",
      ipAddress: device.ipAddress,
      hotspotAddress: device.hotspotAddress ?? "",
      site: device.site,
      status: device.status,
      apiBaseUri: device.apiBaseUri ?? "",
      apiUsername: device.apiUsername ?? "",
      apiSecret: "",
      coaPort: String(device.coaPort || 3799),
      coaSecret: "",
    });
    setDeviceOpen(true);
  };

  const updateDevice = async () => {
    if (!deviceEditId) return;
    setBusy(true);
    try {
      await post("/api/network", {
        action: "UPDATE_DEVICE",
        deviceId: deviceEditId,
        ...deviceForm,
        clearApiSecret,
        clearCoaSecret,
      });
      toast.success(`NAS device ${deviceForm.code} updated (audited)`);
      setDeviceOpen(false);
      setDeviceEditId(null);
      setClearApiSecret(false);
      setClearCoaSecret(false);
      setDeviceForm({ code: "", name: "", vendor: "MIKROTIK", model: "", ipAddress: "", hotspotAddress: "", site: "", status: "OFFLINE", apiBaseUri: "", apiUsername: "", apiSecret: "", coaPort: "3799", coaSecret: "" });
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  };

  const createDevice = async () => {
    setBusy(true);
    try {
      await post("/api/network", { action: "CREATE_DEVICE", ...deviceForm });
      toast.success(`NAS device ${deviceForm.code} registered (audited)`);
      setDeviceOpen(false);
      setDeviceForm({ code: "", name: "", vendor: "MIKROTIK", model: "", ipAddress: "", hotspotAddress: "", site: "", status: "OFFLINE", apiBaseUri: "", apiUsername: "", apiSecret: "", coaPort: "3799", coaSecret: "" });
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  const createPolicy = async () => {
    setBusy(true);
    try {
      await post("/api/network", {
        action: "CREATE_POLICY",
        name: policyForm.name,
        productCode: policyForm.productCode || undefined,
        downloadKbps: Number(policyForm.downloadKbps),
        uploadKbps: Number(policyForm.uploadKbps),
        priority: Number(policyForm.priority || 0),
        ...(policyForm.nasDeviceId ? { nasDeviceId: policyForm.nasDeviceId } : {}),
      });
      toast.success("Speed profile created (audited)");
      setPolicyOpen(false);
      setPolicyForm({ name: "", productCode: "", nasDeviceId: "", downloadKbps: "", uploadKbps: "", priority: "0" });
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  const testDevice = async (device: Data["devices"][number]) => {
    try {
      const r = await post<{ reachable: boolean | null; configured: boolean; state: string; adapter: string; detail: string }>(
        "/api/network",
        { action: "TEST_DEVICE", deviceId: device.id },
      );
      if (r.state === "NOT_CONFIGURED" || r.adapter === "LOG_ONLY") {
        toast.warning(`${device.code}: live enforcement is not configured. Opening NAS adapter settings.`);
        openEditDevice(device);
        return;
      }
      if (r.state === "CONFIGURED_NOT_PROBED" || r.adapter === "RADIUS_COA") {
        toast.info(`${device.code}: ${r.detail}`);
        return;
      }
      if (r.reachable) toast.success(`${device.code}: ${r.detail}`);
      else toast.warning(`${device.code} (${r.adapter}): ${r.detail}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Test failed");
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Active sessions" value={data?.sessions.length ?? 0} sub={`Interim-Update ${data?.interimIntervalSec ?? 300}s`} accent="text-emerald-700" />
        <StatCard label="NAS online" value={data?.devices.filter((d) => d.status === "ONLINE").length ?? 0} sub={`of ${data?.devices.length ?? 0} devices`} />
        <StatCard label="Gateway policies" value={data?.policies.length ?? 0} sub="speed profiles" />
        <StatCard label="Accounting records" value={data?.accounting.length ?? 0} sub="recent" />
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Gateway-specific functionality is isolated behind adapters · strict quota needs NAS-side enforcement</span>
        <div className="ml-auto flex gap-1.5">
          {canWrite ? (
            <>
              <Button size="sm" variant="outline" onClick={() => { setDeviceEditId(null); setClearApiSecret(false); setClearCoaSecret(false); setDeviceForm({ code: "", name: "", vendor: "MIKROTIK", model: "", ipAddress: "", hotspotAddress: "", site: "", status: "OFFLINE", apiBaseUri: "", apiUsername: "", apiSecret: "", coaPort: "3799", coaSecret: "" }); setDeviceOpen(true); }}><Plus className="h-3.5 w-3.5" /> NAS device</Button>
              <Button size="sm" variant="outline" onClick={() => setPolicyOpen(true)}><Plus className="h-3.5 w-3.5" /> Speed profile</Button>
              <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={tick} disabled={ticking}>
                <Signal className="h-4 w-4" /> {ticking ? "Simulating..." : "Simulate accounting tick"}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {loading ? <Spinner /> : loadError ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load network data. Check your connection and try again." />
          <Button variant="outline" onClick={load}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-3">
            {data && data.devices.length > 0 ? data.devices.map((d) => (
              <Card key={d.id} className="shadow-sm">
                <CardContent className="p-4">
                  <div className="flex items-start justify-between">
                    <div>
                      <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
                        <Server className="h-4 w-4 text-slate-500" /> {d.code}
                      </p>
                      <p className="text-xs text-muted-foreground">{d.name} · {d.site}</p>
                    </div>
                    <StatusBadge status={d.status} />
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-1.5 text-xs">
                    <p><span className="text-muted-foreground">Vendor:</span> {d.vendor}</p>
                    <p><span className="text-muted-foreground">RADIUS IP:</span> {d.ipAddress}</p>
                    <p><span className="text-muted-foreground">HotSpot:</span> {d.hotspotAddress ?? "Not configured"}</p>
                    <p><span className="text-muted-foreground">SW:</span> {d.softwareVersion ?? "—"}</p>
                    <p><span className="text-muted-foreground">Last RADIUS contact:</span> {d.lastSeenAt ? fmtDateTime(d.lastSeenAt) : "—"}</p>
                    <p><span className="text-muted-foreground">Management probe:</span> {!d.apiConfigured ? "NOT_CONFIGURED" : (d.managementLastAttemptResult ?? "NOT_CHECKED")}</p>
                    <p><span className="text-muted-foreground">Last probe attempt:</span> {d.managementLastAttemptAt ? fmtDateTime(d.managementLastAttemptAt) : "—"}</p>
                    <p><span className="text-muted-foreground">Last management success:</span> {d.managementLastSeenAt ? fmtDateTime(d.managementLastSeenAt) : "—"}</p>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {Object.entries(d.capabilities ?? {}).map(([k, v]) => (
                      <Badge key={k} variant="outline" className={`text-[10px] ${v ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500 line-through"}`}>
                        {k}
                      </Badge>
                    ))}
                  </div>
                  <div className="mt-2">
                    {d.apiConfigured ? (
                      <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-[10px] text-emerald-700">RouterOS API configured</Badge>
                    ) : d.coaConfigured ? (
                      <Badge variant="outline" className="border-sky-200 bg-sky-50 text-[10px] text-sky-700">RADIUS CoA configured · not probed</Badge>
                    ) : (
                      <Badge variant="outline" className="border-amber-200 bg-amber-50 text-[10px] text-amber-800">LOG_ONLY · no adapter credentials</Badge>
                    )}
                  </div>
                  <div className="mt-2 border-t pt-2 text-[11px] text-muted-foreground">
                    {d.services} services · {d.activeSessions} live sessions · {d.policies} policies
                  </div>
                  {canWrite ? (
                    <div className="mt-2 flex gap-1">
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => openEditDevice(d)}>Edit</Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => testDevice(d)}>Test adapter</Button>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            )) : <EmptyState title="No NAS devices registered" hint={canWrite ? "Register the first gateway with NAS device" : undefined} />}
          </div>

          <div className="rounded-xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3"><SectionTitle>Speed profiles (gateway policies)</SectionTitle></div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Profile</TableHead><TableHead>NAS</TableHead><TableHead>Product</TableHead>
                  <TableHead className="text-right">Download</TableHead><TableHead className="text-right">Upload</TableHead><TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data?.policies.length ? data.policies.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="text-sm font-medium">{p.name}</TableCell>
                    <TableCell className="text-sm">{p.nas ?? "any"}</TableCell>
                    <TableCell className="text-sm">{p.productCode ?? "—"}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{(p.downloadKbps / 1000).toFixed(0)} Mbps</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{(p.uploadKbps / 1000).toFixed(0)} Mbps</TableCell>
                    <TableCell><StatusBadge status={p.status} /></TableCell>
                  </TableRow>
                )) : (
                  <TableRow><TableCell colSpan={6}><EmptyState title="No speed profiles yet" hint={canWrite ? "Create one with Speed profile" : undefined} /></TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <div className="rounded-xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3">
              <SectionTitle>
                <span className="inline-flex items-center gap-1.5"><Wifi className="h-3.5 w-3.5 text-emerald-600" /> Live RADIUS sessions</span>
              </SectionTitle>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Session</TableHead><TableHead>Subscriber</TableHead><TableHead>NAS</TableHead>
                  <TableHead className="text-right">Down / Up</TableHead><TableHead>Duration</TableHead><TableHead>Last update</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!data?.sessions.length ? (
                  <TableRow><TableCell colSpan={6}><EmptyState title="No active sessions" hint="Run the accounting simulator to create sessions" /></TableCell></TableRow>
                ) : data.sessions.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>
                      <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">{s.sessionKey}</code>
                      <p className="mt-0.5 text-xs text-muted-foreground">{s.username} · {s.framedIp}</p>
                    </TableCell>
                    <TableCell>
                      <p className="text-sm">{s.customer ?? "—"}</p>
                      <p className="text-xs text-muted-foreground">{s.product} · {s.subscription}</p>
                    </TableCell>
                    <TableCell className="text-sm">{s.nas}<p className="text-xs text-muted-foreground">{s.site}</p></TableCell>
                    <TableCell className="text-right text-xs tabular-nums">{s.downGb} / {s.upGb} GB</TableCell>
                    <TableCell className="text-xs tabular-nums">{Math.floor(s.sessionTimeSec / 60)} min</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{s.lastUpdateAt ? fmtDateTime(s.lastUpdateAt) : "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardContent className="p-4">
                <SectionTitle><span className="inline-flex items-center gap-1.5"><Activity className="h-3.5 w-3.5 text-emerald-600" /> Accounting stream (idempotent)</span></SectionTitle>
                <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto">
                  {data?.accounting.map((a) => (
                    <li key={a.id} className="flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs">
                      <div className="min-w-0">
                        <p><span className={`font-medium ${a.eventType === "START" ? "text-emerald-700" : a.eventType === "STOP" ? "text-slate-500" : "text-sky-700"}`}>{a.eventType}</span> <span className="text-muted-foreground">{a.session}</span></p>
                        <p className="text-[10px] text-muted-foreground">{a.username} · {gb(a.downMb + a.upMb)} total{a.anomaly ? ` · ${a.anomaly}` : ""}</p>
                        {a.correlationId ? <p className="truncate text-[9px] text-muted-foreground">CID {a.correlationId}</p> : null}
                      </div>
                      <span className="shrink-0 text-[10px] text-muted-foreground">{fmtDateTime(a.reportedAt)}</span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <SectionTitle><span className="inline-flex items-center gap-1.5"><ShieldCheck className="h-3.5 w-3.5 text-emerald-600" /> Enforcement log</span></SectionTitle>
                <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto">
                  {data?.enforcement.map((e) => (
                    <li key={e.id} className="flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs">
                      <div className="min-w-0">
                        <p><span className="font-medium text-slate-700">{e.operation.replace(/_/g, " ")}</span> <span className="text-muted-foreground">via {e.adapter}</span></p>
                        <p className="truncate text-[10px] text-muted-foreground">{e.detail ?? e.subscription ?? "—"}</p>
                        <p className="truncate text-[9px] text-muted-foreground">
                          {e.correlationId ? `CID ${e.correlationId}` : "No correlation ID"} · attempt {e.attempts} · {e.durationMs == null ? "—" : `${e.durationMs}ms`}
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        <StatusBadge status={e.status} className="text-[10px]" />
                        <p className="mt-0.5 text-[10px] text-muted-foreground">{fmtDateTime(e.at)}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </div>
        </>
      )}

      <Dialog open={deviceOpen} onOpenChange={setDeviceOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>{deviceEditId ? "Edit NAS device" : "Register NAS device"}</DialogTitle></DialogHeader>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div><Label>Code</Label><Input value={deviceForm.code} disabled={Boolean(deviceEditId)} onChange={(e) => setDeviceForm((f) => ({ ...f, code: e.target.value }))} placeholder="NAS-LKK-02" /></div>
            <div><Label>Name</Label><Input value={deviceForm.name} onChange={(e) => setDeviceForm((f) => ({ ...f, name: e.target.value }))} /></div>
            <div>
              <Label>Vendor</Label>
              <Select value={deviceForm.vendor} onValueChange={(v) => setDeviceForm((f) => ({ ...f, vendor: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{["MIKROTIK", "OPNSENSE", "CISCO", "OTHER"].map((v) => <SelectItem key={v} value={v}>{v}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div><Label>Model</Label><Input value={deviceForm.model} onChange={(e) => setDeviceForm((f) => ({ ...f, model: e.target.value }))} /></div>
            <div><Label>RADIUS source IP</Label><Input value={deviceForm.ipAddress} onChange={(e) => setDeviceForm((f) => ({ ...f, ipAddress: e.target.value }))} placeholder="10.22.32.1" /></div>
            <div><Label>HotSpot login address</Label><Input value={deviceForm.hotspotAddress} onChange={(e) => setDeviceForm((f) => ({ ...f, hotspotAddress: e.target.value }))} placeholder="10.32.0.1" /></div>
            <div><Label>Site</Label><Input value={deviceForm.site} onChange={(e) => setDeviceForm((f) => ({ ...f, site: e.target.value }))} placeholder="Lekki" /></div>
            <div>
              <Label>Operational status</Label>
              <Select value={deviceForm.status} onValueChange={(v) => setDeviceForm((f) => ({ ...f, status: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="OFFLINE">OFFLINE — not yet authorized</SelectItem>
                  <SelectItem value="ONLINE">ONLINE — provisioned and ready</SelectItem>
                  <SelectItem value="MAINTENANCE">MAINTENANCE — block authentication</SelectItem>
                </SelectContent>
              </Select>
              <p className="mt-1 text-[10px] text-muted-foreground">Keep OFFLINE until its RADIUS client, secret and RouterOS portal configuration are installed and verified.</p>
            </div>
            <div className="col-span-2 rounded-lg border border-dashed p-3">
              <p className="text-xs font-medium text-slate-700">Gateway adapter credentials (write-only, real enforcement)</p>
              <p className="mb-2 text-[10px] text-muted-foreground">RouterOS 7 REST credentials enable live speed changes, disconnects and social rules. The RADIUS/CoA shared secret is unique to this NAS and is used by FreeRADIUS and Change-of-Authorization. For MikroTik it must match this router's /radius secret and incoming CoA configuration. Use a different 64-character hexadecimal secret for every NAS; duplicate secrets are rejected. The secret is encrypted at rest, write-only and never returned; every ONLINE NAS must have one.</p>
              <p className="mb-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-[10px] text-amber-900">LOG_ONLY means neither adapter is configured, so no live command is sent. CoA can target a private management IP when the RADIUS server can route to it. RouterOS REST requires HTTPS with a trusted certificate and the exact IPv4 address registered on this NAS. A private RFC1918 address is allowed only when explicitly registered and covered by the host egress allowlist. Do not expose RouterOS REST publicly.</p>
              <div className="grid grid-cols-2 gap-2">
                <div><Label className="text-[10px]">API base URL</Label><Input className="h-8" value={deviceForm.apiBaseUri} onChange={(e) => setDeviceForm((f) => ({ ...f, apiBaseUri: e.target.value }))} placeholder="https://10.10.0.1" /></div>
                <div><Label className="text-[10px]">API username</Label><Input className="h-8" value={deviceForm.apiUsername} onChange={(e) => setDeviceForm((f) => ({ ...f, apiUsername: e.target.value }))} /></div>
                <div><Label className="text-[10px]">API secret</Label><PasswordInput className="h-8" value={deviceForm.apiSecret} onChange={(e) => setDeviceForm((f) => ({ ...f, apiSecret: e.target.value }))} /></div>
                <div><Label className="text-[10px]">CoA UDP port</Label><Input className="h-8" inputMode="numeric" value={deviceForm.coaPort} onChange={(e) => setDeviceForm((f) => ({ ...f, coaPort: e.target.value }))} /></div>
                <div><Label className="text-[10px]">RADIUS/CoA shared secret</Label><PasswordInput className="h-8" autoComplete="new-password" value={deviceForm.coaSecret} onChange={(e) => setDeviceForm((f) => ({ ...f, coaSecret: e.target.value }))} placeholder={deviceEditId ? (data?.devices.find((d) => d.id === deviceEditId)?.coaConfigured ? "Leave blank to keep current secret" : "Not configured") : ""} /></div>
                {deviceEditId ? (
                  <div className="col-span-2 grid gap-2 text-xs">
                    <label className="flex items-center gap-2"><input type="checkbox" checked={clearApiSecret} onChange={(e) => setClearApiSecret(e.target.checked)} /> Clear stored RouterOS API secret</label>
                    <label className="flex items-center gap-2"><input type="checkbox" checked={clearCoaSecret} disabled={deviceForm.status === "ONLINE"} onChange={(e) => setClearCoaSecret(e.target.checked)} /> Clear stored RADIUS/CoA shared secret</label>
                    <p className="text-[10px] text-muted-foreground">Leave secret fields blank to retain existing credentials. Clearing a shared secret is blocked while a NAS is ONLINE; an OFFLINE NAS cannot authenticate until a new credential is saved.</p>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeviceOpen(false)}>Cancel</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !deviceForm.code || !deviceForm.name || !deviceForm.ipAddress || !deviceForm.site || (deviceForm.vendor === "MIKROTIK" && !deviceForm.hotspotAddress) || !isValidCoaPort(deviceForm.coaPort)} onClick={deviceEditId ? updateDevice : createDevice}>{deviceEditId ? "Save changes" : "Register"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={policyOpen} onOpenChange={setPolicyOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>New speed profile</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div><Label>Profile name</Label><Input value={policyForm.name} onChange={(e) => setPolicyForm((f) => ({ ...f, name: e.target.value }))} /></div>
            <div className="grid grid-cols-3 gap-2">
              <div><Label>Download (kbps)</Label><Input value={policyForm.downloadKbps} onChange={(e) => setPolicyForm((f) => ({ ...f, downloadKbps: e.target.value }))} placeholder="10240" /></div>
              <div><Label>Upload (kbps)</Label><Input value={policyForm.uploadKbps} onChange={(e) => setPolicyForm((f) => ({ ...f, uploadKbps: e.target.value }))} placeholder="5120" /></div>
              <div><Label>Priority</Label><Input value={policyForm.priority} onChange={(e) => setPolicyForm((f) => ({ ...f, priority: e.target.value }))} /></div>
            </div>
            <div><Label>Product code (optional)</Label><Input value={policyForm.productCode} onChange={(e) => setPolicyForm((f) => ({ ...f, productCode: e.target.value }))} placeholder="PRD-DAY-PASS" /></div>
            <div>
              <Label>NAS target (optional)</Label>
              <Select value={policyForm.nasDeviceId || "ANY"} onValueChange={(v) => setPolicyForm((f) => ({ ...f, nasDeviceId: v === "ANY" ? "" : v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="ANY">Any NAS</SelectItem>
                  {data?.devices.map((d) => <SelectItem key={d.id} value={d.id}>{d.code} · {d.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPolicyOpen(false)}>Cancel</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !policyForm.name || !policyForm.downloadKbps || !policyForm.uploadKbps} onClick={createPolicy}>Create</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
