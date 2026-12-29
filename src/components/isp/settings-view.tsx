"use client";

import { useCallback, useEffect, useState } from "react";
import { api, patch, post } from "@/lib/client";
import { fmtDateTime } from "@/lib/format";
import { Spinner, EmptyState, ErrorNote, SectionTitle, StatusBadge } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import type { ViewProps } from "@/components/isp/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { RolePermissionsAdminSection } from "@/components/isp/role-permissions-admin";
import { RefreshCcw, Save, Settings2, UserPlus, Users } from "lucide-react";

type Data = {
  settings: { key: string; value: string; category: string; label?: string; updatedBy?: string; updatedAt: string }[];
  templates: { id: string; code: string; channel: string; subject: string; body: string }[];
};

type StaffUser = { id: string; name: string; email: string; roleCode: string; status: string; phone?: string | null; agent?: string | null; activeSessions: number; lastLoginAt?: string | null; createdAt: string };
type StaffSession = { id: string; user: string; email: string; roleCode: string; createdAt: string; expiresAt: string };

const ROLE_LIST = ["SUPER_ADMIN", "ISP_ADMIN", "FINANCE_MANAGER", "NETWORK_ADMIN", "MARKETING_MANAGER", "SUPPORT_MANAGER", "SUPPORT_AGENT", "AGENT_MANAGER", "AGENT", "AUDITOR"];

function StaffAdminSection() {
  const [users, setUsers] = useState<StaffUser[]>([]);
  const [sessions, setSessions] = useState<StaffSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", password: "", roleCode: "SUPPORT_AGENT", agentCode: "", phone: "" });
  const [roleChange, setRoleChange] = useState<{ userId: string; name: string; email: string; roleCode: string } | null>(null);
  const [suspendUser, setSuspendUser] = useState<StaffUser | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [pwReset, setPwReset] = useState<StaffUser | null>(null);
  const [pwValue, setPwValue] = useState("");
  const [revokeAllOpen, setRevokeAllOpen] = useState(false);
  const [revokeSession, setRevokeSession] = useState<StaffSession | null>(null);
  const [editUser, setEditUser] = useState<StaffUser | null>(null);
  const [editForm, setEditForm] = useState({ name: "", email: "", phone: "" });
  const [deactivateUser, setDeactivateUser] = useState<StaffUser | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [u, s] = await Promise.all([
        api<{ users: StaffUser[] }>("/api/staff"),
        api<{ sessions: StaffSession[] }>("/api/staff/sessions"),
      ]);
      setUsers(u.users);
      setSessions(s.sessions);
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load staff");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const createStaff = async () => {
    setBusy(true);
    try {
      await post("/api/staff", form);
      toast.success(`${form.email} created as ${form.roleCode} (audited)`);
      setOpen(false);
      setForm({ name: "", email: "", password: "", roleCode: "SUPPORT_AGENT", agentCode: "", phone: "" });
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  // Returns success so dialogs only close after the update actually landed.
  const updateUser = async (userId: string, data: Record<string, unknown>): Promise<boolean> => {
    try {
      await patch("/api/staff", { userId, ...data });
      toast.success("Staff user updated (sessions revoked on role/status change)");
      load();
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
      return false;
    }
  };

  const revoke = async (payload: { sessionId?: string; all?: boolean }) => {
    try {
      const r = await post<{ revoked: number }>("/api/staff/sessions", payload);
      toast.success(`${r.revoked} session(s) revoked`);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Revoke failed");
    }
  };

  // crypto.getRandomValues — unpredictable 12-char password, unambiguous chars.
  const generatePassword = () => {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const buf = new Uint32Array(12);
    crypto.getRandomValues(buf);
    setPwValue(Array.from(buf, (n) => chars[n % chars.length]).join(""));
  };

  return (
    <div className="rounded-xl border bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-emerald-600" />
          <SectionTitle>Staff &amp; role administration</SectionTitle>
        </div>
        <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => setOpen(true)}>
          <UserPlus className="h-3.5 w-3.5 mr-1" /> New staff user
        </Button>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead><TableHead>Role</TableHead><TableHead>Status</TableHead>
            <TableHead>Agent link</TableHead><TableHead>Sessions</TableHead><TableHead>Last login</TableHead><TableHead className="w-40">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <TableRow><TableCell colSpan={7}><Spinner /></TableCell></TableRow>
          ) : loadError ? (
            <TableRow>
              <TableCell colSpan={7}>
                <div className="flex items-center gap-3">
                  <div className="flex-1"><ErrorNote message="Couldn't load staff — check your connection and try again." /></div>
                  <Button size="sm" variant="outline" onClick={load}>Retry</Button>
                </div>
              </TableCell>
            </TableRow>
          ) : users.length === 0 ? (
            <TableRow><TableCell colSpan={7}><EmptyState title="No staff users yet" hint="Create the first staff user with New staff user" /></TableCell></TableRow>
          ) : users.map((u) => (
            <TableRow key={u.id}>
              <TableCell>
                <div className="text-sm font-medium">{u.name}</div>
                <div className="text-xs text-muted-foreground">{u.email}</div>
              </TableCell>
              <TableCell>
                <Select value={u.roleCode} onValueChange={(v) => {
                  if (v === u.roleCode) return;
                  // Role changes revoke active sessions (FR-IAM-005) — confirm first.
                  setRoleChange({ userId: u.id, name: u.name, email: u.email, roleCode: v });
                }}>
                  <SelectTrigger className="h-8 w-44 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>{ROLE_LIST.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}</SelectContent>
                </Select>
              </TableCell>
              <TableCell><StatusBadge status={u.status} /></TableCell>
              <TableCell className="text-xs">{u.agent ?? "—"}</TableCell>
              <TableCell className="text-sm tabular-nums">{u.activeSessions}</TableCell>
              <TableCell className="text-xs text-muted-foreground">{u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : "never"}</TableCell>
              <TableCell>
                <div className="flex gap-1">
                  {u.status === "ACTIVE" ? (
                    // Server enforces the last-admin guard (sweep round 3): the
                    // client-side hardcoded-email disable was fragile and spoofable.
                    <Button size="sm" variant="outline" className="h-7"
                      onClick={() => setSuspendUser(u)}>Suspend</Button>
                  ) : (
                    <Button size="sm" variant="outline" className="h-7" onClick={() => updateUser(u.id, { status: "ACTIVE" })}>Activate</Button>
                  )}
                  <Button size="sm" variant="outline" className="h-7"
                    onClick={() => { setEditUser(u); setEditForm({ name: u.name, email: u.email, phone: u.phone ?? "" }); }}>
                    Edit
                  </Button>
                  <Button size="sm" variant="outline" className="h-7"
                    onClick={() => { setPwReset(u); setPwValue(""); }}>
                    Reset&nbsp;pw
                  </Button>
                  {u.status !== "DEACTIVATED" ? (
                    <Button size="sm" variant="outline" className="h-7 text-red-600"
                      onClick={() => setDeactivateUser(u)}>Delete</Button>
                  ) : null}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <div className="mt-4 border-t pt-3">
        <div className="flex items-center justify-between">
          <SectionTitle>Active staff sessions</SectionTitle>
          <Button size="sm" variant="outline" className="h-7" onClick={() => setRevokeAllOpen(true)}>
            Revoke all
          </Button>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {sessions.map((s) => (
            <Badge key={s.id} variant="outline" className="gap-1 bg-slate-50 text-[11px]">
              {s.email} · {fmtDateTime(s.createdAt)}
              <button className="ml-1 text-red-600 hover:underline" onClick={() => setRevokeSession(s)}>revoke</button>
            </Badge>
          ))}
          {sessions.length === 0 ? <span className="text-xs text-muted-foreground">No active sessions</span> : null}
        </div>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>New staff user (audited)</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div><Label>Full name</Label><Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} /></div>
            <div><Label>Email</Label><Input type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} /></div>
            <div><Label>Temporary password (min 8)</Label><Input value={form.password} onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} /></div>
            <div>
              <Label>Role</Label>
              <Select value={form.roleCode} onValueChange={(v) => setForm((f) => ({ ...f, roleCode: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{ROLE_LIST.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            {form.roleCode === "AGENT" ? (
              <div><Label>Agent code (AG-001…)</Label><Input value={form.agentCode} onChange={(e) => setForm((f) => ({ ...f, agentCode: e.target.value }))} placeholder="AG-001" /></div>
            ) : null}
            <div><Label>Phone (optional)</Label><Input value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !form.name || !form.email || form.password.length < 8} onClick={createStaff}>Create</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editUser} onOpenChange={(v) => { if (!v) setEditUser(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Edit staff user</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div><Label>Full name</Label><Input value={editForm.name} onChange={(e) => setEditForm((v) => ({ ...v, name: e.target.value }))} /></div>
            <div><Label>Email address</Label><Input type="email" value={editForm.email} onChange={(e) => setEditForm((v) => ({ ...v, email: e.target.value }))} /></div>
            <div><Label>Phone</Label><Input value={editForm.phone} onChange={(e) => setEditForm((v) => ({ ...v, phone: e.target.value }))} /></div>
            <p className="text-xs text-muted-foreground">Changing the email address revokes active sessions. Role changes are handled separately and also revoke sessions.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditUser(null)}>Cancel</Button>
            <Button disabled={!editUser || editForm.name.trim().length < 2 || !editForm.email.trim()} onClick={async () => {
              if (!editUser) return;
              const saved = await updateUser(editUser.id, { name: editForm.name, email: editForm.email, phone: editForm.phone || null });
              if (saved) setEditUser(null);
            }}>Save changes</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmActionDialog
        open={!!deactivateUser}
        onOpenChange={(v) => { if (!v) setDeactivateUser(null); }}
        title={"Deactivate " + (deactivateUser?.name ?? "staff user") + "?"}
        body="This soft-deletes the account, blocks sign-in, and revokes all active sessions. The account and audit history remain available for compliance."
        confirmLabel="Deactivate account"
        destructive
        onConfirm={async () => {
          if (!deactivateUser) return;
          try {
            await api("/api/staff?id=" + encodeURIComponent(deactivateUser.id), { method: "DELETE" });
            toast.success("Staff account deactivated");
            setDeactivateUser(null);
            load();
          } catch (e) {
            toast.error(e instanceof Error ? e.message : "Deactivation failed");
          }
        }}
      />

      {/* Role change (FR-IAM-005) — changes access and revokes active sessions */}
      <ConfirmActionDialog
        open={!!roleChange}
        onOpenChange={(v) => { if (!v) setRoleChange(null); }}
        title={`Change role — ${roleChange?.email ?? ""}`}
        body={`Set ${roleChange?.email ?? "this user"} to ${roleChange?.roleCode ?? ""}. Changing the role changes what this user can access and revokes active sessions.`}
        confirmLabel="Change role"
        destructive
        busy={confirmBusy}
        onConfirm={async () => {
          if (!roleChange) return;
          setConfirmBusy(true);
          const ok = await updateUser(roleChange.userId, { roleCode: roleChange.roleCode });
          setConfirmBusy(false);
          if (ok) setRoleChange(null);
        }}
      />

      {/* Suspend (FR-IAM-007) — blocks sign-in entirely */}
      <ConfirmActionDialog
        open={!!suspendUser}
        onOpenChange={(v) => { if (!v) setSuspendUser(null); }}
        title={`Suspend ${suspendUser?.name ?? "user"}?`}
        body="Blocks this user from signing in"
        confirmLabel="Suspend user"
        destructive
        busy={confirmBusy}
        onConfirm={async () => {
          if (!suspendUser) return;
          setConfirmBusy(true);
          const ok = await updateUser(suspendUser.id, { status: "SUSPENDED" });
          setConfirmBusy(false);
          if (ok) setSuspendUser(null);
        }}
      />

      {/* Password reset — masked input + generator, replaces the old window.prompt */}
      <Dialog open={!!pwReset} onOpenChange={(v) => { if (!v) setPwReset(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Reset password — {pwReset?.email}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="staff-new-password">New password (min 8)</Label>
              <div className="flex gap-2">
                <PasswordInput id="staff-new-password" value={pwValue} onChange={(e) => setPwValue(e.target.value)} autoComplete="new-password" />
                <Button variant="outline" type="button" onClick={generatePassword}>Generate</Button>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              Copy it before closing — it is shown once here and stored hashed.
            </p>
            <Button size="sm" variant="outline" disabled={!pwValue}
              onClick={() => { navigator.clipboard?.writeText(pwValue); toast.success("Password copied to clipboard"); }}>
              Copy to clipboard
            </Button>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPwReset(null)}>Cancel</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={pwValue.length < 8} onClick={async () => {
              if (!pwReset) return;
              const ok = await updateUser(pwReset.id, { newPassword: pwValue });
              if (ok) { setPwReset(null); setPwValue(""); }
            }}>
              Reset password
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke a single staff session (FR-IAM-008) — confirm first */}
      <ConfirmActionDialog
        open={!!revokeSession}
        onOpenChange={(v) => { if (!v) setRevokeSession(null); }}
        title="Revoke session?"
        body="The user is signed out of that device. They can sign in again with their password."
        confirmLabel="Revoke session"
        destructive
        onConfirm={() => { if (revokeSession) { revoke({ sessionId: revokeSession.id }); setRevokeSession(null); } }}
      />

      {/* Revoke all staff sessions (FR-IAM-008) */}
      <ConfirmActionDialog
        open={revokeAllOpen}
        onOpenChange={(v) => { if (!v) setRevokeAllOpen(false); }}
        title="Revoke all staff sessions?"
        body="Signs out every device this user is logged into"
        confirmLabel="Revoke all"
        destructive
        onConfirm={() => { setRevokeAllOpen(false); revoke({ all: true }); }}
      />
    </div>
  );
}

export function SettingsView({ me }: ViewProps) {
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [tplDrafts, setTplDrafts] = useState<Record<string, { subject: string; body: string }>>({});
  const [error, setError] = useState<string | null>(null);

  const canWrite = me.permissions.includes("*") || me.permissions.includes("settings.write");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api<Data>("/api/settings");
      setData(d);
      setDrafts(Object.fromEntries(d.settings.map((s) => [s.key, s.value])));
      setTplDrafts(Object.fromEntries(d.templates.map((t) => [t.code, { subject: t.subject, body: t.body }])));
      setLoadError(false);
    } catch (e) {
      setLoadError(true);
      toast.error(e instanceof Error ? e.message : "Failed to load settings");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(load, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const saveSetting = async (key: string) => {
    setError(null);
    try {
      await patch("/api/settings", { settingKey: key, value: drafts[key] });
      toast.success(`${key} updated (audited)`);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  };

  const saveTemplate = async (code: string) => {
    try {
      await patch("/api/settings", { templateCode: code, subject: tplDrafts[code].subject, body: tplDrafts[code].body });
      toast.success(`Template ${code} updated`);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    }
  };

  const categories = [...new Set(data?.settings.map((s) => s.category) ?? [])];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">
          {canWrite ? "Changes are permission-gated and audited" : "Read-only view — settings permission required to edit"}
        </span>
      </div>
      <ErrorNote message={error} />

      {loading ? <Spinner /> : loadError ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load settings. Check your connection and try again." />
          <Button variant="outline" onClick={load}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : (
        <>
          {categories.map((cat) => (
            <div key={cat} className="rounded-xl border bg-white shadow-sm">
              <div className="flex items-center gap-2 border-b px-4 py-3">
                <Settings2 className="h-4 w-4 text-emerald-600" />
                <SectionTitle>{cat}</SectionTitle>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Key</TableHead><TableHead>Label</TableHead>
                    <TableHead className="w-44">Value</TableHead><TableHead>Updated</TableHead>
                    {canWrite ? <TableHead className="w-16" /> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data!.settings.filter((s) => s.category === cat).map((s) => (
                    <TableRow key={s.key}>
                      <TableCell><code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">{s.key}</code></TableCell>
                      <TableCell className="text-xs text-muted-foreground">{s.label ?? "—"}</TableCell>
                      <TableCell>
                        {canWrite ? (
                          <Input
                            aria-label={s.label ?? s.key}
                            value={drafts[s.key] ?? s.value}
                            onChange={(e) => setDrafts((d) => ({ ...d, [s.key]: e.target.value }))}
                            className="h-8 text-xs"
                          />
                        ) : (
                          <span className="text-sm tabular-nums">{s.value}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{s.updatedBy ?? "—"} · {fmtDateTime(s.updatedAt)}</TableCell>
                      {canWrite ? (
                        <TableCell>
                          <Button size="sm" variant="outline" className="h-7 w-7 p-0" title="Save" aria-label="Save setting"
                            disabled={drafts[s.key] === s.value}
                            onClick={() => saveSetting(s.key)}>
                            <Save className="h-3.5 w-3.5" />
                          </Button>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ))}

          <div className="rounded-xl border bg-white p-4 shadow-sm">
            <SectionTitle>Notification templates</SectionTitle>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {data?.templates.map((t) => (
                <div key={t.id} className="rounded-lg border p-3">
                  <div className="flex items-center justify-between">
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">{t.code}</code>
                    <Badge variant="outline" className="text-[10px] bg-slate-50">{t.channel}</Badge>
                  </div>
                  <Input
                    value={tplDrafts[t.code]?.subject ?? t.subject}
                    onChange={(e) => setTplDrafts((d) => ({ ...d, [t.code]: { ...d[t.code], subject: e.target.value } }))}
                    className="mt-2 h-8 text-xs font-medium"
                    disabled={!canWrite}
                  />
                  <Textarea
                    value={tplDrafts[t.code]?.body ?? t.body}
                    onChange={(e) => setTplDrafts((d) => ({ ...d, [t.code]: { ...d[t.code], body: e.target.value } }))}
                    rows={2}
                    className="mt-1.5 text-xs"
                    disabled={!canWrite}
                  />
                  {canWrite ? (
                    <Button size="sm" variant="outline" className="mt-2 h-7"
                      onClick={() => saveTemplate(t.code)}>
                      Save template
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>

          {me.role === "SUPER_ADMIN" ? <StaffAdminSection /> : null}
          {me.role === "SUPER_ADMIN" ? <RolePermissionsAdminSection /> : null}

          <div className="rounded-xl border bg-white p-4 shadow-sm">
            <SectionTitle>Role permission matrix</SectionTitle>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {["SUPER_ADMIN", "ISP_ADMIN", "FINANCE_MANAGER", "NETWORK_ADMIN", "MARKETING_MANAGER", "SUPPORT_MANAGER", "SUPPORT_AGENT", "AGENT_MANAGER", "AGENT", "AUDITOR"].map((r) => (
                <StatusBadge key={r} status={r === me.role ? "ACTIVE" : "INACTIVE"} className={r === me.role ? "" : "opacity-50"} />
              ))}
            </div>
            <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
              <li>· Finance: wallet funding/confirmation isolated to FINANCE_MANAGER + admins</li>
              <li>· Subscriptions: lifecycle transitions validated by the subscription service (SRS 6.1)</li>
              <li>· Vouchers: generation, wholesale purchase and redemption each carry distinct permissions</li>
              <li>· Advertising: SUPER_ADMIN + MARKETING_MANAGER hold advertising.write; four-eyes applies — a creator can never approve their own campaign or creative</li>
              <li>· Agents cannot see subscriber financial records beyond their own inventory</li>
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
