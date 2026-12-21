"use client";

// Standalone agent application entry (BRD §6.2 — independently deployable agent app).
// Agents sign in and land directly in their portal — no staff console chrome.
// This is the same verified AgentPortalView the console renders; the page simply
// restricts entry to role AGENT (staff roles see a sign-out hint).
import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { LoginGate } from "@/components/isp/login-gate";
import { AgentPortalView } from "@/components/isp/agent-portal-view";
import { Spinner } from "@/components/isp/shared";
import { Button } from "@/components/ui/button";
import { LogOut } from "lucide-react";
import type { Me } from "@/app/page";

export default function AgentAppPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ user: Me | null }>("/api/auth/me");
      setMe(data.user);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const logout = async () => {
    try {
      await post("/api/auth/logout", {});
      setMe(null);
    } catch { /* session already gone */ }
  };

  if (loading) return <div className="flex min-h-dvh items-center justify-center bg-slate-50"><Spinner label="Loading agent app..." /></div>;

  if (!me || me.role !== "AGENT") {
    // The gate is a complete full-screen layout, so it must own the viewport.
    // (Nesting it inside a max-w-md card cramped phones and squeezed the
    // desktop brand panel; the role-mismatch hint rides on top via `notice`.)
    return (
      <LoginGate
        variant="agent"
        onLogin={load}
        notice={
          me ? (
            <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900">
              <div className="mx-auto flex max-w-md flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                <span>Signed in as {me.role} — this app is for agents.</span>
                <Button size="sm" variant="outline" className="h-8 shrink-0" onClick={logout}>Sign out</Button>
              </div>
            </div>
          ) : null
        }
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="mx-auto max-w-4xl px-4 py-6">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <p className="text-sm font-semibold text-slate-900">MyWorldConnect</p>
            <p className="text-[11px] text-slate-500">Connect. Access. Thrive.</p>
          </div>
          <Button size="sm" variant="outline" onClick={logout}><LogOut className="h-3.5 w-3.5" /> Sign out</Button>
        </div>
        <AgentPortalView me={me} goto={() => {}} runProcessors={async () => {}} />
      </div>
    </div>
  );
}
