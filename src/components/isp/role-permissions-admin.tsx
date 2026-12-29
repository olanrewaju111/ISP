"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner, ErrorNote, SectionTitle } from "@/components/isp/shared";
import { toast } from "sonner";
import { RefreshCcw } from "lucide-react";

type RolePermissionData = {
  roles: { code: string; name: string; description?: string | null; isSystem: boolean; permissionCodes: string[]; locked: boolean }[];
  permissions: { code: string; module: string; action: string; description?: string | null }[];
};

export function RolePermissionsAdminSection() {
  const [data, setData] = useState<RolePermissionData | null>(null);
  const [roleCode, setRoleCode] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api<RolePermissionData>("/api/role-permissions");
      setData(result);
      const current = result.roles.find((role) => role.code === roleCode) ?? result.roles.find((role) => !role.locked) ?? result.roles[0];
      setRoleCode(current?.code ?? "");
      setSelected(current?.permissionCodes ?? []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load role permissions");
    } finally {
      setLoading(false);
    }
  }, [roleCode]);

  useEffect(() => { void load(); }, [load]);

  const activeRole = data?.roles.find((role) => role.code === roleCode);
  const groups = Object.entries((data?.permissions ?? []).reduce<Record<string, RolePermissionData["permissions"]>>((acc, permission) => {
    (acc[permission.module] ??= []).push(permission);
    return acc;
  }, {})).sort(([a], [b]) => a.localeCompare(b));

  const chooseRole = (code: string) => {
    setRoleCode(code);
    setSelected(data?.roles.find((role) => role.code === code)?.permissionCodes ?? []);
  };

  const toggle = (code: string, checked: boolean) => {
    setSelected((current) => checked ? [...new Set([...current, code])] : current.filter((item) => item !== code));
  };

  const save = async () => {
    if (!activeRole || activeRole.locked) return;
    setSaving(true);
    try {
      const result = await api<{ sessionsRevokedForUsers: number }>("/api/role-permissions", {
        method: "PUT", body: JSON.stringify({ roleCode, permissionCodes: selected }),
      });
      toast.success("Permissions saved for " + roleCode, {
        description: "Active sessions revoked for " + result.sessionsRevokedForUsers + " user(s). Users must sign in again.",
      });
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save permissions");
    } finally {
      setSaving(false);
    }
  };

  if (loading && !data) return <div className="rounded-xl border bg-white p-4"><Spinner label="Loading role permissions..." /></div>;
  if (!data) return <div className="rounded-xl border bg-white p-4"><ErrorNote message="Role permissions could not be loaded." /><Button size="sm" variant="outline" onClick={load}>Retry</Button></div>;

  return (
    <div className="rounded-xl border bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <SectionTitle>Role permission management</SectionTitle>
          <p className="mt-1 text-xs text-muted-foreground">Grant or revoke individual permissions. Changes are enforced by API guards and revoke active sessions for affected users.</p>
        </div>
        <div className="flex items-center gap-2">
          <Select value={roleCode} onValueChange={chooseRole}>
            <SelectTrigger className="w-56"><SelectValue placeholder="Select role" /></SelectTrigger>
            <SelectContent>{data.roles.map((role) => <SelectItem key={role.code} value={role.code}>{role.name}</SelectItem>)}</SelectContent>
          </Select>
          <Button size="sm" variant="outline" onClick={load} disabled={loading}><RefreshCcw className="h-3.5 w-3.5" /></Button>
        </div>
      </div>
      {activeRole?.locked ? (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          SUPER_ADMIN is a protected break-glass role. Its full access cannot be reduced or modified here.
        </div>
      ) : activeRole?.code === "AGENT" ? (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          AGENT identities remain agency-scoped and must retain agent.portal. Suspend or deactivate individual users to remove their access.
        </div>
      ) : activeRole?.code === "AUDITOR" ? (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          AUDITOR is read-only. Write, approval and administrator permissions are blocked for this role.
        </div>
      ) : null}
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {groups.map(([module, permissions]) => (
          <section key={module} className="rounded-lg border p-3">
            <div className="mb-2 flex items-center justify-between border-b pb-2">
              <h4 className="text-xs font-semibold tracking-wide text-slate-700">{module.replace(/_/g, " ")}</h4>
              <Badge variant="outline">{permissions.filter((permission) => selected.includes(permission.code)).length}/{permissions.length}</Badge>
            </div>
            <div className="space-y-2">
              {permissions.map((permission) => (
                <label key={permission.code} className="flex cursor-pointer items-start gap-2 text-xs">
                  <input type="checkbox" className="mt-0.5 accent-emerald-600" checked={selected.includes(permission.code)}
                    disabled={activeRole?.locked || saving || (activeRole?.code === "AGENT" && permission.code === "agent.portal")}
                    onChange={(event) => toggle(permission.code, event.target.checked)} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-slate-800">{permission.code}</span>
                    {permission.description ? <span className="block text-muted-foreground">{permission.description}</span> : null}
                  </span>
                  <span className="text-[10px] text-muted-foreground">{permission.action}</span>
                </label>
              ))}
            </div>
          </section>
        ))}
      </div>
      <div className="mt-4 flex items-center justify-between border-t pt-3">
        <span className="text-xs text-muted-foreground">{selected.length} permission(s) selected for {roleCode}</span>
        <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" disabled={!activeRole || activeRole.locked || saving}
          onClick={save}>{saving ? "Saving..." : "Save role permissions"}</Button>
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">The permission catalog is read-only. New permission codes must first be implemented and guarded in the application before assignment.</p>
    </div>
  );
}
