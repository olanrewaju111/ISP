"use client";

import { useState } from "react";
import { post } from "@/lib/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { ErrorNote } from "@/components/isp/shared";
import { Radio, ShieldCheck, Wifi, ArrowRight, type LucideIcon } from "lucide-react";

const DEMO_ACCOUNTS = [
  { email: "adebayo.ogundimu@heedfx.ng", name: "Adebayo Ogundimu", role: "Super Administrator" },
  { email: "funmi.adeleke@heedfx.ng", name: "Funmi Adeleke", role: "ISP Administrator" },
  { email: "chinedu.okafor@heedfx.ng", name: "Chinedu Okafor", role: "Finance Manager" },
  { email: "tunde.bakare@heedfx.ng", name: "Tunde Bakare", role: "Network Administrator" },
  { email: "amaka.eze@heedfx.ng", name: "Amaka Eze", role: "Marketing Manager" },
  { email: "ibrahim.musa@heedfx.ng", name: "Ibrahim Musa", role: "Support Manager" },
  { email: "yusuf.abdulkarim@heedfx.ng", name: "Yusuf Abdulkarim", role: "Agent Manager" },
  { email: "agent.freedomnet@heedfx.ng", name: "Emeka Duru (FreedomNet Hub)", role: "Channel Agent" },
];

// Sweep round 3: the staff directory + demo password used to be advertised on
// the unauthenticated login page — a credible brute-force target in production.
// The roster is a dev/lab affordance and renders only outside production.
const SHOW_DEMO_ROSTER = process.env.NODE_ENV !== "production";

// The login gate is the first thing staff and channel partners see — often on
// a phone. Layout is mobile-first: single column, min 44px touch targets,
// zoom-safe 16px input font on small screens (iOS auto-zooms on <16px focus),
// dynamic-viewport height and safe-area-aware bottom padding. The brand panel
// copy switches per surface via `variant` (console defaults are unchanged).
const GATE_COPY = {
  console: {
    brandTitle: "MyWorldConnect",
    brandSubtitle: "Network & Subscriber Management",
    headline: "One console for customers, subscriptions, wallets, vouchers and the network.",
    credHint: "Enter your staff credentials.",
    bullets: [
      { icon: Wifi, text: "18 functional modules across the subscriber lifecycle" },
      { icon: ShieldCheck, text: "Server-side RBAC on every operation" },
      { icon: ArrowRight, text: "Atomic wallet, idempotent renewals, single-redemption vouchers" },
    ],
  },
  agent: {
    brandTitle: "MyWorldConnect",
    brandSubtitle: "Agent & Channel Partner Portal",
    headline: "The agent app for wholesale stock, retail sales and your own ledger.",
    credHint: "Enter your agent credentials.",
    bullets: [
      { icon: Wifi, text: "Buy wholesale stock and record retail sales in one place" },
      { icon: ShieldCheck, text: "Your ledger only — agents never see each other's books (BR-016)" },
      { icon: ArrowRight, text: "Wallet-funded purchases with transparent receipts" },
    ],
  },
} as const satisfies Record<string, { brandTitle: string; brandSubtitle: string; headline: string; credHint: string; bullets: { icon: LucideIcon; text: string }[] }>;

export function LoginGate({
  onLogin,
  variant = "console",
  notice,
}: {
  onLogin: () => void;
  variant?: "console" | "agent";
  /** Full-width banner rendered above the gate (e.g. role-mismatch hints). */
  notice?: React.ReactNode;
}) {
  const [email, setEmail] = useState(SHOW_DEMO_ROSTER ? DEMO_ACCOUNTS[0].email : "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post("/api/auth/login", { email, password });
      onLogin();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  const quick = async (em: string) => {
    setEmail(em);
    setPassword("demo123");
    setBusy(true);
    setError(null);
    try {
      await post("/api/auth/login", { email: em, password: "demo123" });
      onLogin();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  const copy = GATE_COPY[variant];

  return (
    <div className="flex min-h-dvh flex-col bg-slate-950">
      {notice ? <div className="shrink-0">{notice}</div> : null}
      <div className="flex flex-1 items-center justify-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="grid w-full max-w-5xl overflow-hidden rounded-2xl border border-slate-800 shadow-2xl lg:grid-cols-[1.1fr_1fr]">
          {/* Brand panel */}
          <div className="relative hidden flex-col justify-between bg-gradient-to-br from-emerald-950 via-slate-950 to-slate-950 p-10 lg:flex">
            <div>
              <div className="flex items-center gap-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/15 ring-1 ring-emerald-500/30">
                  <Radio className="h-6 w-6 text-emerald-400" />
                </div>
                <div>
                  <p className="text-lg font-semibold tracking-tight text-white">{copy.brandTitle}</p>
                  <p className="text-xs text-slate-400">{copy.brandSubtitle}</p>
                </div>
              </div>
              <p className="mt-10 max-w-sm text-2xl font-semibold leading-snug text-white">{copy.headline}</p>
              <ul className="mt-6 space-y-3 text-sm text-slate-300">
                {copy.bullets.map((b) => (
                  <li key={b.text} className="flex items-center gap-2"><b.icon className="h-4 w-4 shrink-0 text-emerald-400" /> {b.text}</li>
                ))}
              </ul>
            </div>
            <p className="text-xs text-slate-500">Demo environment · Lagos, Nigeria · NGN</p>
          </div>

          {/* Form panel */}
          <div className="bg-white p-5 sm:p-8 lg:p-10">
            <div className="mb-6 flex items-center gap-2 lg:hidden">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-600/10">
                <Radio className="h-5 w-5 text-emerald-600" />
              </div>
              <div className="min-w-0">
                <p className="font-semibold leading-tight">{copy.brandTitle}</p>
                <p className="text-[11px] leading-tight text-muted-foreground">{copy.brandSubtitle}</p>
              </div>
            </div>
            <h1 className="text-xl font-semibold text-slate-900">Sign in</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {SHOW_DEMO_ROSTER ? <>Use a demo account below, password <code className="rounded bg-slate-100 px-1">demo123</code></> : copy.credHint}
            </p>

            <form onSubmit={submit} className="mt-6 space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="email">Email</Label>
                <Input id="email" type="email" inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={email} onChange={(e) => setEmail(e.target.value)} required className="h-11 text-base sm:text-sm" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="password">Password</Label>
                <PasswordInput id="password" value={password} onChange={(e) => setPassword(e.target.value)} required className="h-11 text-base sm:text-sm" autoComplete="current-password" />
              </div>
              <ErrorNote message={error} />
              <Button type="submit" disabled={busy} className="h-11 w-full bg-emerald-600 hover:bg-emerald-700">
                {busy ? "Signing in..." : "Sign in"}
              </Button>
            </form>

            {SHOW_DEMO_ROSTER ? (
              <div className="mt-6">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Quick switch — role demo</p>
                <div className="mt-2 grid max-h-60 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
                  {DEMO_ACCOUNTS.map((a) => (
                    <button
                      key={a.email}
                      type="button"
                      disabled={busy}
                      onClick={() => quick(a.email)}
                      className="min-h-[44px] rounded-lg border px-3 py-2.5 text-left transition-colors hover:border-emerald-400 hover:bg-emerald-50 active:border-emerald-400 active:bg-emerald-50 disabled:opacity-50"
                    >
                      <p className="text-xs font-medium text-slate-800 truncate">{a.name}</p>
                      <p className="text-[11px] text-muted-foreground">{a.role}</p>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
