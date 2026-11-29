"use client";

import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/client";
import { cn } from "@/lib/utils";
import { LoginGate } from "@/components/isp/login-gate";
import { Console } from "@/components/isp/console";
import { Spinner } from "@/components/isp/shared";

export type Me = {
  id: string;
  name: string;
  email: string;
  role: string;
  agentId: string | null;
  modules: string[];
  permissions: string[];
  agent: { id: string; code: string; businessName: string; status: string } | null;
};

export default function Page() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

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

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const handleLogin = useCallback(() => {
    setRefreshKey((k) => k + 1);
  }, []);

  const handleLogout = useCallback(async () => {
    await post("/api/auth/logout", {}).catch(() => { });
    setMe(null);
    setRefreshKey((k) => k + 1);
  }, []);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-100">
        <Spinner label="Loading Heedfx ISP platform..." />
      </div>
    );
  }

  if (!me) {
    return <LoginGate onLogin={handleLogin} />;
  }

  return (
    <div className={cn("min-h-screen bg-slate-100")}>
      <Console me={me} onLogout={handleLogout} onRefresh={() => setRefreshKey((k) => k + 1)} />
    </div>
  );
}
