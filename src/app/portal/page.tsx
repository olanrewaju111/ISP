"use client";

// MyWorldConnect customer web portal (UI-UX §6) — the browser counterpart of the mobile app.
// Talks to the same verified /api/mobile/* REST surface with the customer session
// cookie (httpOnly) — a credential space fully separate from staff users (FR-IAM,
// FR-CUS-010). Sections: Home, Services & usage (FUP status), Buy internet, Wallet,
// Payments, Support.
//
// UX hardening (adversarial sweep): every async section follows the tri-state
// discipline — loading (spinner), error (inline ErrorNote + Retry), empty
// (meaningful EmptyState). A failed fetch NEVER renders as an empty success.
// Money-moving actions go through a review confirmation; pre-purchase plans
// disclose speed, allowance and fair-usage terms (§6.6/§6.7/§6.9).
import { useCallback, useEffect, useRef, useState } from "react";
import { api, post, patch } from "@/lib/client";
import { naira } from "@/lib/format";
import { clearPortalFundingIntent, readPortalFundingIntent, writePortalFundingIntent } from "@/lib/funding-intent-storage";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatVoucherCodeInputWithCaret } from "@/lib/voucher-format";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Spinner, EmptyState, StatusBadge, ErrorNote } from "@/components/isp/shared";
import { ConfirmActionDialog } from "@/components/isp/confirm-action";
import { toast } from "sonner";
import { Home, Wifi, ShoppingCart, Wallet, LifeBuoy, LogOut, RefreshCcw, Send, Megaphone, ShieldCheck, KeyRound, Copy, Eye, EyeOff, RotateCcw, Router, History, ReceiptText, ChevronDown, ChevronUp, CheckCheck, Download, FileText, Mail, Lock, AlertCircle, ArrowRight, Loader2, Zap, BadgeCheck } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";

type PortalTab = "home" | "services" | "buy" | "wallet" | "payments" | "support";

type HomeData = {
  greeting: string;
  customer: { name: string; code: string; accountNumber: string; email?: string | null; contactVerified: boolean };
  wallet: { balanceNaira: number };
  services: ServiceSummary[];
  expiringSubscriptions: { reference: string; product: string; expiryTime?: string; daysRemaining?: number }[];
  scheduledActivations: { service: string; reference: string; product: string; scheduledActivationTime?: string }[];
  usageTotalMb: number;
  promotions: { id: string; promotion: string; benefit: string; dataMb: number; dataMbUsed: number; status: string }[];
  notifications: { id: string; title: string; body: string; createdAt: string }[];
};

type ServiceSummary = {
  id: string; code: string; name: string; type: string; status: string;
  networkIdentity?: string | null;
  hotspotReconnect?: { serviceId: string } | null;
  activeSubscription: {
    id: string; reference: string; product: string; productCode: string; status: string;
    expiryTime: string | null; daysRemaining: number | null; activationTime: string | null;
    usedMb: number; downloadUsedMb: number; uploadUsedMb: number;
    allowanceMb: number | null; remainingMb: number | null;
    promoDataMb: number; promoDataUsedMb: number; rolloverMb: number; rolloverUsedMb: number; rolloverExpiresAt: string | null;
    autoRenew: boolean; speed: { downKbps: number | null; upKbps: number | null };
    fup: { applicable: boolean; state: string; percentUsed: number | null; usedMb: number | null; thresholdMb: number | null; policyName: string | null; postSpeedKbps: number | null; postAction: string | null; periodKey: string | null };
  } | null;
  connection?: PppoeConnection | null;
};

// BR-043 self-service projection (§27) — what the portal shows about its own
// PPPoE line. The dial-in SECRET never rides this structure: `hasPassword` is
// the only exposure in a summary, the secret itself moves through the audited
// credentials endpoint one reveal/rotation at a time.
type PppoeConnection = {
  username: string;
  hasPassword: boolean;
  boundDevice: string | null;
  boundDeviceAt: string | null;
  session: { online: boolean; startedAt: string | null; lastUpdateAt: string | null; nas: string | null; framedIp: string | null };
};

type ProductRow = {
  id: string; code: string; name: string; category: string; priceNaira: number;
  validityDays?: number | null; validityHours?: number | null;
  allowanceMb?: number | null;
  speed?: { downKbps?: number; upKbps?: number };
  fup?: { applicable?: boolean; disclosure?: string } | null;
};

export default function CustomerPortalPage() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [home, setHome] = useState<HomeData | null>(null);
  const [tab, setTab] = useState<PortalTab>("home");

  const load = useCallback(async () => {
    try {
      const d = await api<HomeData>("/api/mobile/home");
      setHome(d);
      setAuthed(true);
    } catch {
      setAuthed(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const onLogin = () => { load(); };

  const logout = async () => {
    try {
      await post("/api/mobile/auth/logout", {});
      setHome(null);
      setAuthed(false);
    } catch (error) {
      // Keep the authenticated UI visible when server-side revocation failed.
      // Clearing local state here would falsely report logout while the session
      // remains valid on the server.
      toast.error(customerError(error, "We couldn't safely sign you out. Please try again."));
    }
  };

  // Brand splash while the session check runs — matches the sign-in screen so
  // there is no white flash between the two states.
  if (authed === null) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-gradient-to-br from-emerald-950 via-emerald-900 to-teal-950">
        <div className="relative flex h-20 w-20 items-center justify-center" aria-hidden="true">
          <span className="hl-ring absolute inset-0 rounded-full border border-emerald-300/30" />
          <span className="hl-ring absolute inset-0 rounded-full border border-emerald-300/25 [animation-delay:1.8s]" />
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/15 bg-white/10 shadow-lg shadow-emerald-950/40 backdrop-blur">
            <Wifi className="h-7 w-7 text-emerald-300" />
          </span>
        </div>
        <p className="text-sm font-medium text-emerald-100/80">Loading your portal…</p>
      </div>
    );
  }

  // Sign-in screen — split layout: brand promise on the left (desktop), the
  // secure form on the right. Decorative layers are aria-hidden and honour
  // prefers-reduced-motion via the hl-* CSS.
  if (!authed) {
    const perks = [
      { icon: Wifi, title: "Live usage & FUP visibility", sub: "See exactly where your data goes, in real time" },
      { icon: ShoppingCart, title: "Buy & renew in seconds", sub: "Plans activate the moment your payment lands" },
      { icon: Wallet, title: "Wallet with a full ledger", sub: "Top-ups, purchases and refunds — all traceable" },
      { icon: LifeBuoy, title: "Support that responds", sub: "Raise and track tickets around the clock" },
    ];
    return (
      <div className="grid min-h-screen bg-white lg:h-screen lg:grid-cols-[1.08fr_1fr]">
        {/* ── Brand panel (desktop) ─────────────────────────────────────── */}
        <aside className="relative hidden overflow-hidden bg-gradient-to-br from-emerald-950 via-emerald-900 to-teal-950 lg:flex lg:flex-col lg:justify-between" aria-hidden="true">
          <div className="hl-dotgrid absolute inset-0 opacity-60" />
          <div className="hl-orb absolute -top-24 -right-24 h-96 w-96 rounded-full bg-emerald-400/20 blur-3xl" />
          <div className="hl-orb absolute bottom-16 -left-28 h-80 w-80 rounded-full bg-teal-400/15 blur-3xl [animation-delay:3s]" />
          {/* Signal pulse motif */}
          <div className="absolute bottom-10 right-10 h-56 w-56">
            <span className="hl-ring absolute inset-0 rounded-full border border-emerald-300/40" />
            <span className="hl-ring absolute inset-0 rounded-full border border-emerald-300/30 [animation-delay:1.7s]" />
            <span className="hl-ring absolute inset-0 rounded-full border border-emerald-200/20 [animation-delay:3.4s]" />
            <span className="absolute inset-[42%] flex items-center justify-center rounded-full border border-white/15 bg-white/10 backdrop-blur">
              <Wifi className="h-6 w-6 text-emerald-200" />
            </span>
          </div>

          <div className="relative z-10 flex items-center gap-3 p-10">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/15 bg-white/10 backdrop-blur">
              <Wifi className="h-6 w-6 text-emerald-300" />
            </span>
            <div>
              <p className="text-lg font-bold tracking-tight text-white">MyWorldConnect</p>
              <p className="text-xs text-emerald-200/80">Connect. Access. Thrive.</p>
              <p className="text-xs text-emerald-200/70">Subscriber management platform</p>
            </div>
          </div>

          <div className="relative z-10 max-w-lg px-10">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-300/80">Customer portal</p>
            <h1 className="mt-3 text-4xl font-bold leading-tight tracking-tight text-white">
              Your connection,<br />beautifully under control.
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-emerald-100/70">
              One secure sign-in for every MyWorldConnect service — usage, plans, wallet and support, all in one place.
            </p>

            <ul className="mt-9 space-y-4">
              {perks.map((p) => (
                <li key={p.title} className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/10">
                    <p.icon className="h-4 w-4 text-emerald-300" />
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-white">{p.title}</p>
                    <p className="text-xs text-emerald-100/60">{p.sub}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <div className="relative z-10 flex flex-wrap items-center gap-x-5 gap-y-2 px-10 pb-8 text-[11px] font-medium text-emerald-100/60">
            <span className="flex items-center gap-1.5"><ShieldCheck className="h-3.5 w-3.5 text-emerald-300" /> Device-scoped sessions</span>
            <span className="flex items-center gap-1.5"><Zap className="h-3.5 w-3.5 text-emerald-300" /> Instant activation</span>
            <span className="flex items-center gap-1.5"><BadgeCheck className="h-3.5 w-3.5 text-emerald-300" /> Transparent FUP terms</span>
          </div>
        </aside>

        {/* ── Form panel ────────────────────────────────────────────────── */}
        <main className="relative flex flex-col items-center justify-center px-4 py-10 sm:px-6">
          <div className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-emerald-50 to-transparent lg:hidden" aria-hidden="true" />

          {/* Compact brand header (mobile / tablet) */}
          <div className="relative mb-8 flex items-center gap-3 lg:hidden">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-600 to-teal-600 shadow-lg shadow-emerald-600/30">
              <Wifi className="h-6 w-6 text-white" />
            </span>
            <div>
              <p className="text-lg font-bold tracking-tight text-slate-900">MyWorldConnect</p>
              <p className="text-xs text-emerald-700">Connect. Access. Thrive.</p>
              <p className="text-xs text-muted-foreground">Customer self-service portal</p>
            </div>
          </div>

          <div className="w-full max-w-md">
            <div className="mb-6">
              <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-600">Welcome back</p>
              <h2 className="mt-1.5 text-2xl font-bold tracking-tight text-slate-900">Sign in to your portal</h2>
              <p className="mt-1.5 text-sm text-muted-foreground">Manage services, usage, wallet and support — from any device.</p>
            </div>

            <CustomerLoginCard onLogin={onLogin} />

            {/* Sweep round 3: seeded demo credentials are a dev affordance — they
                do not render in production builds. */}
            {process.env.NODE_ENV !== "production" ? (
              <p className="mt-4 rounded-lg border border-dashed border-emerald-200 bg-emerald-50/60 px-3 py-2 text-center font-mono text-[11px] text-emerald-800/80">
                demo · demo.customer@heedfx.test / demo-pass-2026
              </p>
            ) : null}

            <p className="mt-6 flex items-center justify-center gap-1.5 text-center text-[11px] text-muted-foreground">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
              Sessions are device-scoped — review or revoke them anytime under Devices &amp; sign-in.
            </p>
          </div>
        </main>
      </div>
    );
  }

  const tabs: { key: typeof tab; label: string; icon: React.ReactNode }[] = [
    { key: "home", label: "Home", icon: <Home className="h-4 w-4" /> },
    { key: "services", label: "Services & usage", icon: <Wifi className="h-4 w-4" /> },
    { key: "buy", label: "Buy internet", icon: <ShoppingCart className="h-4 w-4" /> },
    { key: "wallet", label: "Wallet", icon: <Wallet className="h-4 w-4" /> },
    { key: "payments", label: "Payments", icon: <ReceiptText className="h-4 w-4" /> },
    { key: "support", label: "Support", icon: <LifeBuoy className="h-4 w-4" /> },
  ];

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-3">
          <div>
            <p className="text-lg font-bold text-emerald-800">MyWorldConnect</p>
            <p className="text-[11px] text-muted-foreground">{home?.greeting} · {home?.customer.accountNumber}</p>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="bg-emerald-50 text-emerald-700">Wallet {home ? naira(home.wallet.balanceNaira, false) : ""}</Badge>
            <Button size="sm" variant="outline" onClick={logout}>Sign out</Button>
          </div>
        </div>
        <nav className="mx-auto flex max-w-4xl gap-1 overflow-x-auto px-4 pb-2">
          {tabs.map((t) => (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors ${tab === t.key ? "bg-emerald-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}>
              {t.icon} {t.label}
            </button>
          ))}
        </nav>
        <div className="mx-auto max-w-4xl px-4 pb-3"><AdSlot /></div>
      </header>

      <main className="mx-auto max-w-4xl space-y-4 px-4 py-6">
        {tab === "home" ? <PortalHome home={home} reload={load} go={setTab} /> : null}
        {tab === "services" ? <PortalServices reloadHome={load} /> : null}
        {tab === "buy" ? <PortalBuy reloadHome={load} go={setTab} /> : null}
        {tab === "wallet" ? <PortalWallet home={home} reloadHome={load} go={setTab} /> : null}
        {tab === "payments" ? <PortalPayments /> : null}
        {tab === "support" ? <PortalSupport /> : null}
      </main>
    </div>
  );
}

function CustomerLoginCard({ onLogin }: { onLogin: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      // BR-045: the response discloses cap evictions — a phone that was
      // "signed out by itself" gets an explanation, not a mystery.
      const d = await post<{ evictedSessions?: number }>("/api/portal/auth/login", { email, password });
      toast.success("Welcome back!");
      if (d.evictedSessions) toast.info(`Signed out ${d.evictedSessions} older device session${d.evictedSessions === 1 ? "" : "s"} — each account keeps its newest 8.`);
      onLogin();
    } catch (e) {
      setError(customerError(e, "We couldn't sign you in. Check your email and password, then try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="rounded-2xl border border-slate-200/80 bg-white/90 shadow-xl shadow-emerald-950/5 backdrop-blur">
      <CardContent className="space-y-4 p-6 sm:p-8">
        <div className="space-y-1.5">
          <Label htmlFor="portal-email" className="text-[13px] font-medium text-slate-700">Email address</Label>
          <div className="relative">
            <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <Input
              id="portal-email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              type="email"
              inputMode="email"
              placeholder="you@example.com"
              autoComplete="email"
              aria-invalid={error ? true : undefined}
              className="h-12 rounded-xl border-slate-200 bg-slate-50/60 pl-10 text-[15px] transition-colors focus-visible:border-emerald-500 focus-visible:bg-white focus-visible:ring-emerald-500/20"
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="portal-password" className="text-[13px] font-medium text-slate-700">Password</Label>
          <div className="relative">
            <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <Input
              id="portal-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              type={showPwd ? "text" : "password"}
              autoComplete="current-password"
              aria-invalid={error ? true : undefined}
              onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
              className="h-12 rounded-xl border-slate-200 bg-slate-50/60 pl-10 pr-11 text-[15px] transition-colors focus-visible:border-emerald-500 focus-visible:bg-white focus-visible:ring-emerald-500/20"
            />
            <button
              type="button"
              onClick={() => setShowPwd((v) => !v)}
              aria-label={showPwd ? "Hide password" : "Show password"}
              aria-pressed={showPwd}
              className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40"
            >
              {showPwd ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
        </div>
        {error ? (
          <div role="alert" aria-live="polite" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] leading-snug text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}
        <Button
          type="button"
          className="h-12 w-full rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 text-[15px] font-semibold text-white shadow-lg shadow-emerald-600/25 transition-all hover:from-emerald-500 hover:to-teal-500 hover:shadow-emerald-600/35"
          disabled={busy || !email || !password}
          onClick={submit}
        >
          {busy ? (
            <><Loader2 className="h-4 w-4 animate-spin" /> Signing in…</>
          ) : (
            <>Sign in <ArrowRight className="h-4 w-4" aria-hidden="true" /></>
          )}
        </Button>
        <p className="text-center text-[13px] leading-relaxed text-muted-foreground">
          No account? Register from the MyWorldConnect mobile app — or the Account tab of any MyWorldConnect hotspot portal — then sign in here.
        </p>
      </CardContent>
    </Card>
  );
}

// FR-CUS-004 on the web — the portal half of the hotspot self-registration
// promise (§25: "enter it in the app or portal to verify your contact").
// The 6-digit code arrives over the contact channel in production (dev OTP
// echo gate in the lab); verification flips contactVerified on the portal
// identity AND verifiedEmail/verifiedPhone on the customer row, and survives
// the same hardened endpoint the mobile app uses (per-IP + per-account caps).
function VerifyContactCard({ email, reload }: { email: string; reload: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await post("/api/mobile/auth/verify", { email, code: code.trim() });
      toast.success("Contact verified — thank you!");
      setCode("");
      reload();
    } catch (e) {
      setError(customerError(e, "We couldn't verify that code. Check it and try again, or request a new code."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="border-sky-200 bg-sky-50">
      <CardContent className="space-y-2 p-4">
        <p className="flex items-center gap-2 text-sm font-medium text-sky-900"><ShieldCheck className="h-4 w-4" /> Verify your contact</p>
        <p className="text-xs text-muted-foreground">We sent a 6-digit code to {email}. Enter it below to prove the contact channel and finish setting up your account.</p>
        <div className="flex gap-2">
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
            placeholder="6-digit code"
            inputMode="numeric"
            autoComplete="one-time-code"
            className="font-mono tracking-widest"
            onKeyDown={(e) => { if (e.key === "Enter" && !busy && code.trim().length === 6) submit(); }}
          />
          <Button className="shrink-0 bg-sky-600 hover:bg-sky-700" disabled={busy || code.trim().length !== 6} onClick={submit}>
            {busy ? "Verifying…" : "Verify"}
          </Button>
        </div>
        {error ? <p className="text-xs text-red-600">{error}</p> : null}
      </CardContent>
    </Card>
  );
}

function PortalHome({ home, reload, go }: { home: HomeData | null; reload: () => void; go: (t: PortalTab) => void }) {
  const [reconnectingServiceId, setReconnectingServiceId] = useState<string | null>(null);
  const reconnect = async (serviceId: string) => {
    if (reconnectingServiceId) return;
    setReconnectingServiceId(serviceId);
    try {
      const result = await post<{ loginUrl: string }>("/api/mobile/hotspot/reconnect", { serviceId });
      if (!result.loginUrl) throw new Error("The hotspot did not provide a login address.");
      window.location.assign(result.loginUrl);
    } catch (error) {
      toast.error(customerError(error, "We couldn't reconnect this device. Check your Wi-Fi connection and try again."));
    } finally {
      setReconnectingServiceId(null);
    }
  };
  if (!home) return <Spinner />;
  const activeServices = home.services.filter((s) => s.activeSubscription);
  const activeCount = activeServices.length;
  return (
    <div className="space-y-4">
      {!home.customer.contactVerified && home.customer.email ? <VerifyContactCard email={home.customer.email} reload={reload} /> : null}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Wallet balance</p><p className="mt-1 text-xl font-bold text-emerald-700">{naira(home.wallet.balanceNaira, false)}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Active plans</p><p className="mt-1 text-xl font-bold">{activeCount}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Expiring soon</p><p className="mt-1 text-xl font-bold text-amber-600">{home.expiringSubscriptions.length}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Scheduled activations</p><p className="mt-1 text-xl font-bold">{home.scheduledActivations.length}</p></CardContent></Card>
      </div>
      {home.expiringSubscriptions.length > 0 ? (
        <Card className="border-amber-200 bg-amber-50"><CardContent className="flex items-center justify-between p-4 text-sm text-amber-800">
          <span>{home.expiringSubscriptions.map((e) => `${e.product} (${e.daysRemaining ?? "?"}d left)`).join(" · ")}</span>
          <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" onClick={() => go("buy")}>Renew now</Button>
        </CardContent></Card>
      ) : null}
      {home.promotions.length > 0 ? (
        <Card className="border-violet-200 bg-violet-50"><CardContent className="p-4 text-sm text-violet-800">
          <b>Promotional balances (separate from paid data):</b>{" "}
          {home.promotions.map((p) => `${p.promotion}: ${(p.dataMb / 1024).toFixed(1)}GB (${p.status.toLowerCase()})`).join(" · ")}
        </CardContent></Card>
      ) : null}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-800">Current subscriptions &amp; data balance</h2>
            <p className="text-xs text-muted-foreground">Your active plans, remaining allowance and recent network usage.</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => go("services")}>All services</Button>
        </div>
        {activeServices.length ? activeServices.map((service) => {
          const sub = service.activeSubscription!;
          return (
            <Card key={service.id}>
              <CardContent className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold text-slate-800">{service.name}</p>
                    <p className="text-xs text-muted-foreground">{sub.product} · {sub.productCode} · {sub.reference}</p>
                  </div>
                  <StatusBadge status={service.status} />
                </div>
                {service.hotspotReconnect ? (
                  <Button
                    size="sm"
                    className="h-8 bg-sky-600 px-3 text-xs hover:bg-sky-700"
                    disabled={reconnectingServiceId !== null}
                    onClick={() => void reconnect(service.hotspotReconnect!.serviceId)}
                  >
                    <Wifi className="mr-1.5 h-4 w-4" />
                    {reconnectingServiceId === service.id ? "Reconnecting…" : "Reconnect now"}
                  </Button>
                ) : null}
                <div className="grid grid-cols-2 gap-2 rounded-lg border bg-slate-50 p-3 text-xs sm:grid-cols-4">
                  <div>
                    <p className="text-muted-foreground">Data balance</p>
                    <p className="text-base font-semibold text-emerald-700">{sub.remainingMb === null ? "Unlimited" : `${(sub.remainingMb / 1024).toFixed(2)} GB`}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Bundle allowance</p>
                    <p className="font-semibold">{sub.allowanceMb === null ? "Unlimited" : `${(sub.allowanceMb / 1024).toFixed(2)} GB`}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Total used</p>
                    <p className="font-semibold">{(sub.usedMb / 1024).toFixed(2)} GB</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Expires</p>
                    <p className="font-semibold">{sub.expiryTime ? new Date(sub.expiryTime).toLocaleString() : "No fixed expiry"}</p>
                  </div>
                </div>
              </CardContent>
            </Card>
          );
        }) : (
          <Card><CardContent className="p-4 text-sm text-muted-foreground">No active subscription yet. Choose a plan from Buy internet to get connected.</CardContent></Card>
        )}
        {home.services.filter((service) => !service.activeSubscription).map((service) => (
          <Card key={`history-${service.id}`}>
            <CardContent className="space-y-3 p-4">
              <div>
                <p className="font-semibold text-slate-800">{service.name}</p>
                <p className="text-xs text-muted-foreground">No active plan · historical usage</p>
              </div>
              <UsageHistoryPanel serviceId={service.id} />
            </CardContent>
          </Card>
        ))}
      </section>
      <DevicesCard />
      <PortalNotifications onRefreshHome={reload} />
    </div>
  );
}

// BR-045 self-service device sessions (RUNBOOK §36) — the portal half of
// "sign out everywhere". Lists THIS account's live sessions (device label,
// IP, stamps, which row is THIS device) and revokes one device or all
// others. Rail discipline: sign-out-everywhere here always preserves the
// session the caller is holding; the header's Sign out stays the
// current-device rail; the password reset stays the kill-everything rail
// (documented in the review dialog so the three never blur together).
type DeviceSessionRow = { id: string; deviceLabel: string | null; ipAddress: string | null; createdAt: string; expiresAt: string; current: boolean };

function DevicesCard() {
  const [sessions, setSessions] = useState<DeviceSessionRow[] | null>(null);
  const [cap, setCap] = useState<number | null>(null);
  const [error, setError] = useState(false);
  // which mutation is in flight: "others" or "one:<id>" — drives the busy
  // flags without blocking unrelated rows
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmOthers, setConfirmOthers] = useState(false);

  const load = useCallback(async () => {
    // all setState after the await — mount-effect safe (see PortalSupport)
    try {
      const d = await api<{ cap: number; sessions: DeviceSessionRow[] }>("/api/mobile/auth/sessions");
      setSessions(d.sessions);
      setCap(d.cap);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  const revokeOne = async (id: string) => {
    setBusy(`one:${id}`);
    try {
      await post("/api/mobile/auth/sessions", { action: "REVOKE_ONE", sessionId: id });
      toast.success("Device signed out");
      await load();
    } catch (e) {
      toast.error(customerError(e, "We couldn't sign out that device. Please try again."));
    } finally {
      setBusy(null);
    }
  };

  const revokeOthers = async () => {
    setBusy("others");
    try {
      const d = await post<{ revoked: number }>("/api/mobile/auth/sessions", { action: "REVOKE_OTHERS" });
      toast.success(`${d.revoked} other device session${d.revoked === 1 ? "" : "s"} signed out — this device stays signed in.`);
      setConfirmOthers(false);
      await load();
    } catch (e) {
      toast.error(customerError(e, "We couldn't sign out your other devices. Please try again."));
    } finally {
      setBusy(null);
    }
  };

  const others = sessions ? sessions.filter((s) => !s.current) : [];

  return (
    <Card>
      <CardContent className="space-y-2 p-4">
        <div className="flex items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="h-4 w-4 text-emerald-700" /> Devices &amp; sign-in</p>
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => void load()} aria-label="Refresh device sessions" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        </div>
        {error ? (
          <div className="space-y-2">
            <ErrorNote message="Couldn't load your device sessions." />
            <Button variant="outline" size="sm" onClick={() => void load()}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
          </div>
        ) : sessions === null ? (
          <Spinner label="Loading device sessions..." />
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {sessions.length} live session{sessions.length === 1 ? "" : "s"}
              {cap ? ` — the newest ${cap} stay signed in; a new device signs out the oldest.` : ""}
            </p>
            <ul className="space-y-1.5">
              {sessions.map((s) => (
                <li key={s.id} className={`rounded-lg border px-3 py-2 text-sm ${s.current ? "border-emerald-200 bg-emerald-50/60" : "bg-white"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <b className="truncate">{s.deviceLabel ?? "Unnamed device"}</b>
                        {s.current ? <Badge className="bg-emerald-600 hover:bg-emerald-700">This device</Badge> : null}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {s.ipAddress ?? "IP not recorded"} · signed in {fmtStamp(s.createdAt)} · expires {fmtStamp(s.expiresAt)}
                      </span>
                    </span>
                    {!s.current ? (
                      <Button variant="outline" size="sm" className="shrink-0" disabled={busy !== null} onClick={() => void revokeOne(s.id)}>
                        <LogOut className="mr-1.5 h-4 w-4" /> {busy === `one:${s.id}` ? "Signing out..." : "Sign out"}
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              disabled={busy !== null || others.length === 0}
              onClick={() => setConfirmOthers(true)}
            >
              <LogOut className="mr-1.5 h-4 w-4" />
              {others.length > 0 ? `Sign out other devices (${others.length})` : "No other devices signed in"}
            </Button>
            <ConfirmActionDialog
              open={confirmOthers}
              onOpenChange={setConfirmOthers}
              title="Sign out other devices?"
              body={`All ${others.length} other live session${others.length === 1 ? "" : "s"} will be signed out immediately${others.length === 1 ? "" : " — including any phone or tablet using the account"}. THIS device stays signed in. If a device was not yours, also rotate your password from the app — this action alone does not change the credential.`}
              confirmLabel={`Sign out ${others.length} device${others.length === 1 ? "" : "s"}`}
              destructive
              busy={busy === "others"}
              onConfirm={() => void revokeOthers()}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

// Sweep round 3 (deepening): the portal never called the mark-read endpoint —
// notifications piled up unread forever with no badge. This block loads the
// dedicated notifications feed (whole-set unread count via the route's
// aggregate), highlights unread rows, and offers mark-all-read.
type NotificationRow = { id: string; title: string; body: string; template: string; status: string; createdAt: string; readAt: string | null; relatedType: string; relatedId: string };

function PortalNotifications({ onRefreshHome }: { onRefreshHome: () => void }) {
  const [feed, setFeed] = useState<{ unread: number; notifications: NotificationRow[] } | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await api<{ unread: number; notifications: NotificationRow[] }>("/api/mobile/notifications");
      setFeed(d);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  const markAllRead = async () => {
    setBusy(true);
    try {
      await post("/api/mobile/notifications", {}); // empty body = mark ALL read (route contract)
      await load();
      onRefreshHome();
    } catch {
      // the refresh below still re-syncs the badge
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={() => { void load(); onRefreshHome(); }} aria-label="Refresh notifications" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Notifications</span>
        {feed && feed.unread > 0 ? <Badge className="bg-emerald-600 hover:bg-emerald-700">{feed.unread} new</Badge> : null}
        {feed && feed.unread > 0 ? (
          <Button variant="ghost" size="sm" className="ml-auto" disabled={busy} onClick={() => void markAllRead()}>
            <CheckCheck className="mr-1 h-4 w-4" /> Mark all read
          </Button>
        ) : null}
      </div>
      {error ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load your notifications." />
          <Button variant="outline" size="sm" onClick={() => void load()}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : feed === null ? (
        <Spinner label="Loading notifications..." />
      ) : (
        <ul className="space-y-1.5">
          {feed.notifications.map((n) => (
            <li key={n.id} className={`rounded-lg border px-3 py-2 text-sm ${n.readAt ? "bg-white" : "border-emerald-200 bg-emerald-50/50"}`}>
              <b>{n.title}</b> — <span className="text-muted-foreground">{n.body}</span>
              {n.readAt ? null : <span className="ml-1.5 text-[10px] font-semibold uppercase text-emerald-700">new</span>}
            </li>
          ))}
          {feed.notifications.length === 0 ? <li className="text-sm text-muted-foreground">No notifications yet.</li> : null}
        </ul>
      )}
    </div>
  );
}

// BR-042 Stage-8 — sponsored slot (CUSTOMER_APP surface, consent-gated).
// /api/ads/serve enforces consent + targeting + window/budget server-side; the
// portal only ever renders what the endpoint returns. The impression is counted
// by fetching the tracking pixel (so ad-blocked viewers produce no billing
// events), clicks go through the platform redirect tracker, and the viewer's
// identity never reaches the ad event tables (anonymised daily-rotating hash).
// Consent is explicit and reversible here: OFF by default, with both opt-in and
// opt-out living on the slot itself (PATCH /api/mobile/ad-consent).
type ServeResponse = {
  ad: null | {
    placementId: string;
    title: string;
    body: string | null;
    imageUrl: string | null;
    impressionUrl: string;
    clickUrl: string | null;
  };
  reason: string;
};

function AdSlot() {
  const [ad, setAd] = useState<ServeResponse["ad"]>(null);
  const [state, setState] = useState<"loading" | "ad" | "off" | "none">("loading");
  const [busy, setBusy] = useState(false);
  const countedRef = useRef("");

  const load = useCallback(async () => {
    setState("loading");
    try {
      const d = await api<ServeResponse>("/api/ads/serve");
      if (d.ad) { setAd(d.ad); setState("ad"); }
      else if (d.reason === "CONSENT_REQUIRED") { setAd(null); setState("off"); }
      else { setAd(null); setState("none"); }
    } catch {
      setAd(null); setState("none"); // silent — an ad outage must never break the portal
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  // Impression counting: fetch the 1x1 pixel only when the tile is actually
  // shown (and once per shown placement). The serve endpoint never counts by
  // itself, so an ad that never renders is an ad that never bills.
  useEffect(() => {
    if (ad && ad.placementId !== countedRef.current) {
      countedRef.current = ad.placementId;
      fetch(ad.impressionUrl, { cache: "no-store" }).catch(() => { });
    }
  }, [ad]);

  const setConsent = async (v: boolean) => {
    setBusy(true);
    try {
      await patch("/api/mobile/ad-consent", { adConsent: v });
      toast.success(v
        ? "Sponsored content enabled — you can turn it off again any time"
        : "Sponsored content turned off — no ad will be served to this account");
      if (!v) { setAd(null); setState("off"); } else load();
    } catch (e) {
      toast.error(customerError(e, "We couldn't save your sponsored-content preference. Please try again."));
    } finally { setBusy(false); }
  };

  if (state === "loading" || state === "none") return null;
  if (state === "off") return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-slate-300 bg-white px-3 py-2 text-xs text-muted-foreground">
      <span>Sponsored content is <b>off</b> for this account — ads are strictly opt-in.</span>
      <Button size="sm" variant="outline" className="h-7 shrink-0" disabled={busy} onClick={() => setConsent(true)}>Turn on</Button>
    </div>
  );
  return ad ? (
    <Card className="border-emerald-200 bg-emerald-50/60"><CardContent className="p-4">
      <div className="flex items-center justify-between">
        <Badge variant="outline" className="bg-white text-[10px] uppercase tracking-wide text-slate-500">Sponsored</Badge>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-muted-foreground" disabled={busy} onClick={() => setConsent(false)}>Turn off</Button>
      </div>
      <div className="mt-2 flex items-start gap-3">
        {ad.imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={ad.imageUrl} alt="" referrerPolicy="no-referrer" className="h-14 w-24 shrink-0 rounded object-cover" />
        ) : null}
        <div className="min-w-0">
          <p className="text-sm font-semibold text-slate-800">{ad.title}</p>
          {ad.body ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{ad.body}</p> : null}
        </div>
      </div>
      {ad.clickUrl ? (
        <a href={ad.clickUrl} target="_blank" rel="noopener noreferrer sponsored"
          className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-700 underline-offset-2 hover:underline">
          Learn more <Megaphone className="h-3 w-3" />
        </a>
      ) : null}
    </CardContent></Card>
  ) : null;
}

function AutoRenewToggle({ sub }: { sub: NonNullable<ServiceSummary["activeSubscription"]> }) {
  const [enabled, setEnabled] = useState<boolean>(sub.autoRenew ?? false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!sub.id || !sub.expiryTime) return null;

  const apply = async () => {
    setBusy(true);
    try {
      await post(`/api/mobile/subscriptions/${sub.id}/auto-renew`, { enabled: !enabled });
      setEnabled(!enabled);
      toast.success(!enabled
        ? `Auto-renewal enabled — ${sub.product} will renew from your wallet before expiry (full-or-nothing debit). If funds are insufficient the renewal retries, then the plan expires.`
        : "Auto-renewal disabled — the plan will expire at its expiry time.");
      setConfirming(false);
    } catch (e) {
      toast.error(customerError(e, "We couldn't update auto-renewal. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input type="checkbox" checked={enabled} aria-label={`Auto-renew ${sub.product}`} onChange={() => setConfirming(true)} />
        Auto-renew ({enabled ? "on" : "off"})
      </label>
      <ConfirmActionDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={enabled ? "Disable auto-renewal?" : "Enable auto-renewal?"}
        body={enabled
          ? `${sub.product} will NOT renew automatically — it expires at the expiry time shown above. You can buy a plan manually any time.`
          : `${sub.product} will renew automatically from your wallet balance before expiry (full-or-nothing debit). Renewal date: ${new Date(sub.expiryTime).toLocaleDateString()}. If funds are insufficient the renewal retries, then the plan expires.`}
        confirmLabel={enabled ? "Disable auto-renew" : "Enable auto-renew"}
        busy={busy}
        onConfirm={apply}
      />
    </>
  );
}

// §27 My connection — the customer's own PPPoE dial-in facts: username, secret
// (revealed/rotated only through the audited credentials endpoint), the BR-043
// device binding and the live session. Deliberate doctrine split: the customer
// can handle the SECRET from here but never the BINDING — a stolen credential
// must not be able to unbind itself, so "move to a new router" points at
// support (RESET_DEVICE_BINDING stays staff-only, Runbook §26).
function ConnectionPanel({ serviceId, conn, onChanged }: { serviceId: string; conn: PppoeConnection; onChanged: () => void }) {
  const [revealed, setRevealed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rotating, setRotating] = useState(false);

  const call = async (action: "REVEAL_PASSWORD" | "ROTATE_PASSWORD") => {
    setBusy(true);
    try {
      const d = await post<{ password: string | null }>(`/api/mobile/services/${serviceId}/credentials`, { action });
      if (d.password) {
        if (action === "ROTATE_PASSWORD") {
          toast.success("Dial-in password replaced — shown below once. Update your router with it before the next reconnect.");
          onChanged();
        }
        setRevealed(d.password);
      } else {
        toast.error("No dial-in password is provisioned on this line yet.");
      }
    } catch (e) {
      toast.error(customerError(e, "We couldn't update your connection details. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const copy = (value: string) => {
    navigator.clipboard?.writeText(value)
      .then(() => toast.success("Copied"))
      .catch(() => toast.error("Copy failed — select the text instead"));
  };

  return (
    <div className="mt-3 space-y-2 rounded-lg border bg-slate-50/70 p-3">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500"><KeyRound className="h-3.5 w-3.5" /> My connection</p>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted-foreground">Username</span>
        <span className="flex items-center gap-1.5">
          <code className="font-mono text-xs text-slate-700">{conn.username}</code>
          <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Copy username" onClick={() => copy(conn.username)}><Copy className="h-3.5 w-3.5" /></Button>
        </span>
      </div>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted-foreground">Password</span>
        <span className="flex items-center gap-1.5">
          {revealed ? (
            <>
              <code className="font-mono text-xs text-slate-700">{revealed}</code>
              <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Copy password" onClick={() => copy(revealed)}><Copy className="h-3.5 w-3.5" /></Button>
              <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Hide password" disabled={busy} onClick={() => setRevealed(null)}><EyeOff className="h-3.5 w-3.5" /></Button>
              <Button variant="outline" size="sm" className="h-7" disabled={busy} onClick={() => setRotating(true)}>
                <RotateCcw className="h-3.5 w-3.5" /> Rotate
              </Button>
            </>
          ) : (
            <>
              <code className="font-mono text-xs text-slate-400">{conn.hasPassword ? "••••••••••••••••" : "not set"}</code>
              {conn.hasPassword ? (
                <Button variant="outline" size="sm" className="h-7" disabled={busy} onClick={() => call("REVEAL_PASSWORD")}><Eye className="h-3.5 w-3.5" /> Show</Button>
              ) : null}
              <Button variant="outline" size="sm" className="h-7" disabled={busy} onClick={() => setRotating(true)}>
                <RotateCcw className="h-3.5 w-3.5" /> {conn.hasPassword ? "Rotate" : "Set password"}
              </Button>
            </>
          )}
        </span>
      </div>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted-foreground">Bound router</span>
        <span className="text-xs">
          {conn.boundDevice ? (
            <code className="font-mono text-slate-700"><Router className="mr-1 inline h-3.5 w-3.5" />{conn.boundDevice}{conn.boundDeviceAt ? ` · since ${new Date(conn.boundDeviceAt).toLocaleDateString()}` : ""}</code>
          ) : (
            <span className="text-slate-500">Not bound yet — the first router that connects claims this line</span>
          )}
        </span>
      </div>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted-foreground">Session</span>
        {conn.session.online ? (
          <span className="flex items-center gap-1.5 text-xs font-medium text-emerald-700">
            <span className="h-2 w-2 rounded-full bg-emerald-500" /> Online now
            <span className="font-normal text-muted-foreground">
              {conn.session.framedIp ? ` · ${conn.session.framedIp}` : ""}{conn.session.nas ? ` · via ${conn.session.nas}` : ""}
            </span>
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-xs text-slate-500">
            <span className="h-2 w-2 rounded-full bg-slate-300" /> Offline — no live session right now
          </span>
        )}
      </div>
      <p className="text-[11px] leading-snug text-muted-foreground">
        {conn.boundDevice
          ? "Moving to a new router? Contact support to reset the device binding — a stolen password cannot unbind itself."
          : "One-device rule: whichever router first connects stays the only one that can use these credentials."}
      </p>
      <ConfirmActionDialog
        open={rotating}
        onOpenChange={setRotating}
        title={conn.hasPassword ? "Rotate the dial-in password?" : "Set a dial-in password?"}
        body={conn.hasPassword
          ? "A new password is generated and shown once. Your router must be updated with it before its next reconnect — until then the old password keeps the live session online but cannot re-authenticate. The bound router stays bound."
          : "A new password is generated and shown once — enter it in your router's PPPoE settings to bring the line up."}
        confirmLabel="Generate new password"
        busy={busy}
        onConfirm={() => call("ROTATE_PASSWORD")}
      />
    </div>
  );
}

// §27 extension — per-service usage history (UI-UX §6.5). The detail endpoint
// (/api/mobile/services/[id]) is ownership-checked server-side (FR-CUS-010 404
// on any service not owned by the caller) and projects sessions WITHOUT any
// secret field (no sessionKey, no RADIUS secrets). The panel fetches lazily —
// only when the customer expands it — and every expand refetches, because
// usage is live accounting, not a snapshot. Tri-state inside: spinner, error
// + Retry (a failed fetch must never read as "no sessions"), empty state.
type ServiceDetailSessions = {
  voucherHistory?: {
    code: string;
    status: string;
    soldAt: string | null;
    redeemedAt: string | null;
    expiresAt: string | null;
    productName: string;
    productCode: string;
    subscriptionReference: string;
    subscriptionStatus: string;
  }[];
  sessions: {
    username: string; framedIp: string | null; status: string;
    startedAt: string; stoppedAt: string | null;
    sessionTimeSec: number; accountingDelayNote: string; inputMb: number; outputMb: number;
  }[];
  dailyUsage?: {
    days: { day: string; downMb: number; upMb: number }[];
    truncated: boolean;
    timeZone: string;
    derivedNote: string;
  };
  monthlyUsage?: {
    months: { month: string; downMb: number; upMb: number }[];
    truncated: boolean;
    timeZone: string;
    derivedNote: string;
  };
};

function mbTick(v: number): string {
  if (v === 0) return "0";
  if (v < 1024) return `${Math.round(v)}M`;
  if (v < 10240) return `${(v / 1024).toFixed(1)}G`;
  // Big values compact ("313G") — a wide label overflows the 44px axis gutter
  // and recharts clips the leading digits (found live: "312.5G" → "12.5G").
  return `${Math.round(v / 1024)}G`;
}

function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2026-11" → "Nov 25" — month name plus 2-digit year stays unambiguous when
// the window spans two calendar years (a bare "11" would read as two Novembers).
function monthTick(v: string): string {
  const [y, m] = v.split("-");
  const idx = Number(m) - 1;
  return idx >= 0 && idx < MONTH_SHORT.length ? `${MONTH_SHORT[idx]} ${y.slice(2)}` : v;
}

// "2026-11-24T09:30:00.000Z" → localized "24 Nov 2026, 09:30" — one formatter
// for the payments + ticket thread stamps so both surfaces age the same way.
// An unparseable stamp renders as an em dash instead of "Invalid Date".
function fmtStamp(iso: string | null): string {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—";
}

// "WALLET_FUNDING" → "wallet funding" — SCREAMING_SNAKE enums read as words.
function humanize(s: string): string {
  return s.toLowerCase().replace(/_/g, " ");
}

function customerError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  const message = error.message.trim();
  if (!message || /^[A-Z][A-Z0-9_]{2,}$/.test(message) || /prisma|database|sql|stack trace|internal server error/i.test(message)) {
    return fallback;
  }
  return message;
}

function UsageHistoryPanel({ serviceId }: { serviceId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ServiceDetailSessions | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  // Chart view: per-day (default GET, 14d) vs per-month (?months=6 rollup).
  // Monthly data is fetched on demand and refetched on every switch — same
  // live-accounting discipline as the expand refetch.
  const [view, setView] = useState<"days" | "months">("days");
  const [monthly, setMonthly] = useState<NonNullable<ServiceDetailSessions["monthlyUsage"]> | null>(null);
  const [monthlyError, setMonthlyError] = useState(false);
  const [monthlyBusy, setMonthlyBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    setError(false);
    try {
      const d = await api<ServiceDetailSessions>(`/api/mobile/services/${serviceId}`);
      setData(d);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }, [serviceId]);

  const loadMonthly = useCallback(async () => {
    setMonthlyBusy(true);
    setMonthlyError(false);
    try {
      const d = await api<ServiceDetailSessions>(`/api/mobile/services/${serviceId}?months=6`);
      setMonthly(d.monthlyUsage ?? null);
    } catch {
      setMonthlyError(true);
    } finally {
      setMonthlyBusy(false);
    }
  }, [serviceId]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) load(); // fresh fetch on every expand — history is live accounting
  };

  const showMonths = () => {
    setView("months");
    loadMonthly();
  };

  return (
    <div className="mt-3">
      <Button variant="outline" size="sm" className="h-7" onClick={toggle} aria-expanded={open}>
        <History className="mr-1 h-3.5 w-3.5" /> {open ? "Hide voucher & usage history" : "Voucher & usage history"}
      </Button>
      {open ? (
        <div className="mt-2 space-y-2 rounded-lg border bg-slate-50/70 p-3">
          {error ? (
            <div className="space-y-2">
              <ErrorNote message="Couldn't load your usage history — check your connection and try again." />
              <Button variant="outline" size="sm" onClick={load} disabled={busy}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
            </div>
          ) : data === null ? (
            <Spinner label="Loading usage history..." />
          ) : (
            <>
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-700">Loaded vouchers for this service</h3>
                {data.voucherHistory?.length ? (
                  <ul className="space-y-2">
                    {data.voucherHistory.map((voucher) => (
                      <li key={voucher.subscriptionReference} className="rounded border bg-white p-2 text-xs">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <p className="font-mono font-semibold text-slate-800">{voucher.code}</p>
                            <p className="text-muted-foreground">{voucher.productName} · {voucher.productCode}</p>
                          </div>
                          <StatusBadge status={voucher.subscriptionStatus === "ACTIVE" ? "ACTIVE" : voucher.status} />
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-3 text-muted-foreground">
                          <span>Subscription {voucher.subscriptionReference}</span>
                          {voucher.redeemedAt ? <span>Loaded {fmtStamp(voucher.redeemedAt)}</span> : null}
                          {voucher.expiresAt ? <span>Expires {fmtStamp(voucher.expiresAt)}</span> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">No vouchers have been loaded onto this service yet.</p>
                )}
              </section>
              {data.sessions.length ? <>
              {data.dailyUsage ? (
                <div>
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <div className="flex items-center gap-0.5 rounded-md border bg-white p-0.5">
                      <button type="button" onClick={() => setView("days")} aria-pressed={view === "days"}
                        className={view === "days" ? "rounded bg-slate-900 px-2 py-0.5 font-medium text-white" : "rounded px-2 py-0.5 hover:bg-slate-100"}>
                        Days
                      </button>
                      <button type="button" onClick={showMonths} aria-pressed={view === "months"}
                        className={view === "months" ? "rounded bg-slate-900 px-2 py-0.5 font-medium text-white" : "rounded px-2 py-0.5 hover:bg-slate-100"}>
                        Months
                      </button>
                    </div>
                    <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-emerald-600" /> Down</span>
                    <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-sky-600" /> Up</span>
                    <span>
                      {view === "days" ? `last ${data.dailyUsage.days.length} days` : monthly ? `last ${monthly.months.length} months` : ""}
                      {" · "}{data.dailyUsage.timeZone}
                    </span>
                  </div>
                  {view === "days" ? (
                    <>
                      <ResponsiveContainer width="100%" height={140}>
                        <BarChart data={data.dailyUsage.days} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                          <XAxis dataKey="day" tick={{ fontSize: 10 }} tickFormatter={(v: string) => v.slice(5)} />
                          <YAxis tick={{ fontSize: 10 }} width={44} tickFormatter={mbTick} allowDecimals={false} />
                          <Tooltip
                            formatter={(v: number | string, name: string) => [`${(Number(v) / 1024).toFixed(2)} GB`, name === "downMb" ? "Down" : "Up"]}
                            labelFormatter={(d) => d.slice(5)}
                            contentStyle={{ fontSize: 11, borderRadius: 8 }}
                          />
                          <Bar dataKey="downMb" name="downMb" stackId="u" fill="#059669" />
                          <Bar dataKey="upMb" name="upMb" stackId="u" fill="#0284c7" radius={[2, 2, 0, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                      <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                        {data.dailyUsage.derivedNote}
                        {data.dailyUsage.truncated
                          ? " Partial view — accounting event volume exceeded the rollup cap; recent activity may be under-counted."
                          : ""}
                      </p>
                    </>
                  ) : monthlyError && monthly === null ? (
                    <div className="space-y-2">
                      <ErrorNote message="Couldn't load the monthly view — check your connection and try again." />
                      <Button variant="outline" size="sm" onClick={loadMonthly} disabled={monthlyBusy}>
                        <RefreshCcw className="mr-1.5 h-4 w-4" /> Retry
                      </Button>
                    </div>
                  ) : monthly === null ? (
                    <Spinner label="Loading monthly usage..." />
                  ) : (
                    <>
                      <ResponsiveContainer width="100%" height={140}>
                        <BarChart data={monthly.months} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                          <XAxis dataKey="month" tick={{ fontSize: 10 }} tickFormatter={monthTick} />
                          <YAxis tick={{ fontSize: 10 }} width={44} tickFormatter={mbTick} allowDecimals={false} />
                          <Tooltip
                            formatter={(v: number | string, name: string) => [`${(Number(v) / 1024).toFixed(2)} GB`, name === "downMb" ? "Down" : "Up"]}
                            labelFormatter={(m) => monthTick(m as string)}
                            contentStyle={{ fontSize: 11, borderRadius: 8 }}
                          />
                          <Bar dataKey="downMb" name="downMb" stackId="u" fill="#059669" />
                          <Bar dataKey="upMb" name="upMb" stackId="u" fill="#0284c7" radius={[2, 2, 0, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                      <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                        {monthly.derivedNote}
                        {monthly.truncated
                          ? " Partial view — accounting volume exceeded the rollup caps; some months may be under-counted."
                          : ""}
                      </p>
                    </>
                  )}
                </div>
              ) : null}
              <ul className="space-y-2">
                {data.sessions.map((s, i) => (
                  <li key={`${s.startedAt}-${i}`} className="rounded border bg-white p-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <StatusBadge status={s.status} />
                      <span className="text-muted-foreground">
                        {new Date(s.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
                      <span>Duration {s.stoppedAt ? fmtDuration(s.sessionTimeSec) : `${fmtDuration(s.sessionTimeSec)} · ongoing`}</span>
                      {s.framedIp ? <span>IP <code className="font-mono">{s.framedIp}</code></span> : null}
                      <span>Data {((s.inputMb + s.outputMb) / 1024).toFixed(2)} GB</span>
                    </div>
                  </li>
                ))}
              </ul>
              <p className="text-[11px] text-muted-foreground">{data.sessions[0].accountingDelayNote}</p>
              </> : <p className="text-sm text-muted-foreground">No usage sessions have been recorded for this service yet.</p>}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function PortalServices({ reloadHome }: { reloadHome: () => void }) {
  const [services, setServices] = useState<ServiceSummary[] | null>(null);
  const [servicesError, setServicesError] = useState(false);

  const load = useCallback(async () => {
    setServicesError(false);
    try {
      const d = await api<{ services: ServiceSummary[] }>("/api/mobile/services");
      setServices(d.services);
    } catch {
      // Distinct from the empty state — a failed fetch must never read as "no services".
      setServicesError(true);
    }
  }, []);
  useEffect(() => { load(); }, [load, reloadHome]);

  if (servicesError) {
    return (
      <div className="space-y-3">
        <ErrorNote message="Couldn't load your services — check your connection and try again." />
        <Button variant="outline" onClick={load}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
      </div>
    );
  }
  if (services === null) return <Spinner />;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={load} aria-label="Refresh" title="Refresh"><RefreshCcw className="h-4 w-4" /></Button>
        <span className="text-xs text-muted-foreground">Services &amp; usage</span>
      </div>
      {!services.length ? (
        <EmptyState title="No services yet" hint="Your installer links your PPPoE line to this account" />
      ) : (
        <>
          {services.map((s) => (
        <Card key={s.id}><CardContent className="p-4">
                   <div className="flex items-center justify-between">
            <p className="font-semibold text-slate-800">{s.name} <span className="text-xs font-normal text-muted-foreground">({s.code} · {s.type.toLowerCase()})</span></p>
            <StatusBadge status={s.status} />
          </div>
          {s.activeSubscription ? (
            <div className="mt-3 space-y-2 text-sm">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <b>{s.activeSubscription.product}</b>
                <span className="text-[11px] text-muted-foreground">{s.activeSubscription.productCode} · {s.activeSubscription.reference}</span>
                <span className="text-xs text-muted-foreground">— {s.activeSubscription.expiryTime ? `expires ${new Date(s.activeSubscription.expiryTime).toLocaleDateString()}` : "no fixed expiry"}{s.activeSubscription.daysRemaining !== null ? ` (${s.activeSubscription.daysRemaining}d left)` : ""}</span>
              </div>
              <div className="grid grid-cols-2 gap-2 rounded-lg border bg-slate-50 p-3 text-xs sm:grid-cols-3">
                <div><p className="text-muted-foreground">Bundle allowance</p><p className="font-semibold">{s.activeSubscription.allowanceMb === null ? "Unlimited" : `${(s.activeSubscription.allowanceMb / 1024).toFixed(2)} GB`}</p></div>
                <div><p className="text-muted-foreground">Data balance</p><p className="font-semibold text-emerald-700">{s.activeSubscription.remainingMb === null ? "Unlimited" : `${(s.activeSubscription.remainingMb / 1024).toFixed(2)} GB`}</p></div>
                <div><p className="text-muted-foreground">Total used</p><p className="font-semibold">{(s.activeSubscription.usedMb / 1024).toFixed(2)} GB</p></div>
                <div><p className="text-muted-foreground">Download used</p><p className="font-semibold">{(s.activeSubscription.downloadUsedMb / 1024).toFixed(2)} GB</p></div>
                <div><p className="text-muted-foreground">Upload used</p><p className="font-semibold">{(s.activeSubscription.uploadUsedMb / 1024).toFixed(2)} GB</p></div>
                <div><p className="text-muted-foreground">Promotional balance</p><p className="font-semibold">{s.activeSubscription.promoDataMb > 0 ? `${Math.max(0, (s.activeSubscription.promoDataMb - s.activeSubscription.promoDataUsedMb) / 1024).toFixed(2)} GB` : "—"}</p></div>
                {s.activeSubscription.rolloverMb > 0 ? <div><p className="text-muted-foreground">Rollover remaining</p><p className="font-semibold">{(Math.max(0, s.activeSubscription.rolloverMb - s.activeSubscription.rolloverUsedMb) / 1024).toFixed(2)} GB</p></div> : null}
              </div>
              {s.activeSubscription.fup.applicable ? (
                <div className="space-y-1">
                  <div className="flex justify-between text-[11px] text-muted-foreground"><span>Fair-use threshold · {s.activeSubscription.fup.policyName ?? "FUP"}</span><span>{s.activeSubscription.fup.percentUsed ?? 0}%</span></div>
                  <div className="h-2 overflow-hidden rounded bg-slate-100">
                    <div className={`h-full rounded ${(s.activeSubscription.fup.percentUsed ?? 0) >= 100 ? "bg-red-500" : (s.activeSubscription.fup.percentUsed ?? 0) >= 75 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${Math.min(100, s.activeSubscription.fup.percentUsed ?? 0)}%` }} />
                  </div>
                  <p className="text-[11px] text-muted-foreground">Fair usage: {s.activeSubscription.fup.state.toLowerCase()}</p>
                </div>
              ) : null}
              <AutoRenewToggle sub={s.activeSubscription} />
            </div>
          ) : <p className="mt-2 text-sm text-muted-foreground">No active plan — buy internet to go online.</p>}
          {s.connection ? <ConnectionPanel serviceId={s.id} conn={s.connection} onChanged={load} /> : null}
          <UsageHistoryPanel serviceId={s.id} />
        </CardContent></Card>
      ))}
          <p className="text-[11px] text-muted-foreground">Usage reflects the last interim update from the network.</p>
        </>
      )}
    </div>
  );
}

function PortalBuy({ reloadHome, go }: { reloadHome: () => void; go: (t: PortalTab) => void }) {
  const [products, setProducts] = useState<ProductRow[] | null>(null);
  const [services, setServices] = useState<{ id: string; name: string }[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [serviceId, setServiceId] = useState("");
  const [productId, setProductId] = useState("");
  const [autoRenew, setAutoRenew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [voucherCode, setVoucherCode] = useState("");
  const [voucherBusy, setVoucherBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError(false);
    setProducts(null);
    try {
      const [p, s] = await Promise.all([
        api<{ products: ProductRow[] }>("/api/mobile/products"),
        api<{ services: { id: string; name: string }[] }>("/api/mobile/services"),
      ]);
      setProducts(p.products);
      setServices(s.services);
      if (s.services[0] && !serviceId) setServiceId(s.services[0].id);
    } catch {
      // A failed fetch must never read as "no plans available" (adversarial sweep:
      // the silent catch here blocked the core purchase flow with no explanation).
      setLoadError(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { load(); }, [load]);

  const selected = products?.find((p) => p.id === productId) ?? null;
  const serviceName = services.find((s) => s.id === serviceId)?.name ?? "";

  const buy = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await post<{ hotspot: { mac: string; nas: string; loginUrl: string | null } | null }>("/api/mobile/subscriptions", { serviceId, productId, activationMode: "NOW", autoRenew });
      setReviewing(false);
      reloadHome();
      if (res.hotspot?.loginUrl) {
        toast.success("Plan activated successfully — reconnecting your hotspot");
        window.setTimeout(() => { window.location.assign(res.hotspot!.loginUrl!); }, 500);
      } else {
        toast.success("Plan activated. Your service is ready; reconnect when the hotspot is available.");
        go("services");
      }
    } catch (e) {
      toast.error(customerError(e, "We couldn't complete your purchase. Check your wallet balance and try again."));
    } finally {
      setBusy(false);
    }
  };

  const redeemVoucher = async () => {
    if (!serviceId) {
      toast.error("Select a service line before redeeming the voucher");
      return;
    }
    setVoucherBusy(true);
    try {
      const res = await post<{ subscription: { reference: string; product: string; expiresAt: string | null }; service: { name: string }; hotspot: { mac: string; nas: string; loginUrl: string | null } | null }>(
        "/api/mobile/vouchers/redeem",
        { code: voucherCode, serviceId },
      );
      setVoucherCode("");
      setProductId("");
      reloadHome();
      if (res.hotspot?.loginUrl) {
        toast.success(`Voucher activated: ${res.subscription.product} — reconnecting ${res.service.name}`);
        window.setTimeout(() => { window.location.assign(res.hotspot!.loginUrl!); }, 500);
      } else {
        toast.success(`Voucher activated: ${res.subscription.product} on ${res.service.name}. Reconnect when the hotspot is available.`);
        go("services");
      }
    } catch (e) {
      toast.error(customerError(e, "We couldn't apply that voucher. Check the code and selected service, then try again."));
    } finally {
      setVoucherBusy(false);
    }
  };

  if (loadError) {
    return (
      <div className="space-y-3">
        <ErrorNote message="Couldn't load the plan catalogue — check your connection and try again." />
        <Button variant="outline" onClick={load}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
      </div>
    );
  }
  if (products === null) return <Spinner />;

  return (
    <div className="space-y-3">
      <div className="rounded-lg border bg-white p-4">
        <p className="text-sm font-semibold text-slate-800">Buy internet — instant activation from your wallet</p>
        {!services.length ? (
          <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            You need a provisioned service line before you can buy a plan. Contact support if your line should already be active.
          </p>
        ) : (
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div><Label htmlFor="buy-service">Service line</Label>
              <Select value={serviceId} onValueChange={setServiceId}>
                <SelectTrigger id="buy-service"><SelectValue placeholder="Select line" /></SelectTrigger>
                <SelectContent>{services.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div><Label htmlFor="buy-plan">Plan</Label>
              <Select value={productId} onValueChange={setProductId}>
                <SelectTrigger id="buy-plan"><SelectValue placeholder="Select plan" /></SelectTrigger>
                <SelectContent className="max-h-56">
                  {products.map((p) => <SelectItem key={p.id} value={p.id}>{p.name} — {naira(p.priceNaira, false)} · {p.validityHours ? `${p.validityHours}h` : `${p.validityDays ?? 30}d`}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {selected ? (
              <div className="md:col-span-2 rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 text-xs text-slate-700">
                <b>{selected.name}</b> — speed {selected.speed?.downKbps ? `${(selected.speed.downKbps / 1000).toFixed(1)} Mbps down / ${selected.speed?.upKbps ? `${(selected.speed.upKbps / 1000).toFixed(1)} Mbps up` : "—"}` : "—"}
                {" · allowance "}{selected.allowanceMb ? `${(selected.allowanceMb / 1024).toFixed(1)} GB` : "unlimited (subject to fair usage)"}
                {selected.fup?.applicable && selected.fup?.disclosure ? <span className="mt-1 block text-[11px] text-muted-foreground">{selected.fup.disclosure}</span> : null}
              </div>
            ) : null}
          </div>
        )}
        <label htmlFor="buy-autorenew" className="mt-3 flex items-center gap-2 text-sm"><input id="buy-autorenew" type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} /> Auto-renew this plan (full-or-nothing debit)</label>
        <Button className="mt-3 bg-emerald-600 hover:bg-emerald-700" disabled={busy || !serviceId || !productId} onClick={() => setReviewing(true)}>
          {busy ? "Purchasing..." : "Review purchase"}
        </Button>
      </div>
      <div className="rounded-lg border bg-white p-4">
        <p className="text-sm font-semibold text-slate-800">Redeem voucher</p>
        <p className="text-xs text-muted-foreground">Apply a voucher code to the selected service line. The voucher activates that service, not the wallet.</p>
        <div className="flex gap-2">
          <Input
            value={voucherCode}
            onChange={(e) => {
              const input = e.currentTarget;
              const next = formatVoucherCodeInputWithCaret(input.value, input.selectionStart);
              setVoucherCode(next.value);
              requestAnimationFrame(() => {
                if (input.isConnected) input.setSelectionRange(next.caret, next.caret);
              });
            }}
            placeholder="Enter your voucher code"
            className="flex-1"
          />
          <Button className="shrink-0 bg-emerald-600 hover:bg-emerald-700" disabled={voucherBusy || !serviceId || !voucherCode} onClick={redeemVoucher}>
            {voucherBusy ? "Redeeming..." : "Redeem voucher"}
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          No voucher? Get one from a MyWorldConnect retailer or partner, or earn through promotions.
        </p>
      </div>
      {products.length ? (
        <div className="grid gap-2 md:grid-cols-3">
          {products.map((p) => (
            <Card key={p.id}><CardContent className="p-3 text-xs">
              <p className="font-semibold text-slate-800">{p.name}</p>
              <p className="text-muted-foreground">{p.category.toLowerCase().replace(/_/g, " ")} · {p.validityHours ? `${p.validityHours}h` : `${p.validityDays ?? 30}d`}</p>
              <p className="mt-1 text-base font-bold text-emerald-700">{naira(p.priceNaira, false)}</p>
            </CardContent></Card>
          ))}
        </div>
      ) : (
        <EmptyState title="No plans available" hint="Plans appear here as soon as marketing publishes the catalogue" />
      )}
      <ConfirmActionDialog
        open={reviewing}
        onOpenChange={setReviewing}
        title="Confirm purchase"
        body={selected
          ? `Buy ${selected.name} for ${naira(selected.priceNaira, false)} on ${serviceName || "your line"} — activated immediately, debited from your wallet${autoRenew ? ", with auto-renewal on (full-or-nothing debit before expiry)" : ""}.`
          : "Select a plan first."}
        confirmLabel={`Buy now — ${selected ? naira(selected.priceNaira, false) : ""}`}
        busy={busy}
        onConfirm={buy}
      />
    </div>
  );
}

function PortalWallet({ home, reloadHome, go }: { home: HomeData | null; reloadHome: () => void; go: (t: PortalTab) => void }) {
  const fundIntentRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const [amount, setAmount] = useState("");
  const [provider, setProvider] = useState<"FLUTTERWAVE" | "OPAY">("FLUTTERWAVE");
  const [busy, setBusy] = useState(false);
  const [payments, setPayments] = useState<{ id: string; reference: string; amountNaira: number; status: string; provider: string; initiatedAt: string }[] | null>(null);
  const [paymentsTruncated, setPaymentsTruncated] = useState(false);
  const [paymentsError, setPaymentsError] = useState(false);

  const load = useCallback(async () => {
    setPaymentsError(false);
    setPayments(null);
    try {
      const d = await api<{ payments: NonNullable<typeof payments>; truncated?: boolean }>("/api/mobile/payments");
      setPayments(d.payments);
      setPaymentsTruncated(d.truncated === true);
    } catch {
      setPaymentsError(true);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const fund = async () => {
    setBusy(true);
    try {
      const fingerprint = `${Number(amount)}:${provider}`;
      if (!fundIntentRef.current || fundIntentRef.current.fingerprint !== fingerprint) {
        const restored = readPortalFundingIntent(fingerprint);
        fundIntentRef.current = restored ?? { fingerprint, key: crypto.randomUUID() };
        writePortalFundingIntent(fundIntentRef.current);
      }
      const res = await post<{ payment: { reference: string; status: string; checkoutUrl?: string | null }; note?: string }>("/api/mobile/wallet/fund", {
        amountNaira: Number(amount),
        provider,
        redirectUrl: "/portal",
        idempotencyKey: fundIntentRef.current.key,
      });
      if (res.payment.status === "FAILED" || res.payment.status === "EXPIRED") {
        fundIntentRef.current = null;
        clearPortalFundingIntent();
        toast.error("That funding attempt did not complete. Start a new funding request to try again.");
        return;
      }
      if (res.payment.status === "INITIATED" && !res.payment.checkoutUrl) {
        toast.info(res.note ?? "Your funding request is still processing. Do not submit another payment yet.");
        return;
      }
      fundIntentRef.current = null;
      clearPortalFundingIntent();
      if (res.payment.checkoutUrl) {
        toast.success(provider === "OPAY"
          ? "OPay cashier ready — continue in the OPay app and return here after approval."
          : "Flutterwave checkout ready — complete payment and return here.");
        // Same-tab navigation avoids popup blockers after the awaited API call.
        // The provider returns the customer to /portal after checkout.
        window.location.assign(res.payment.checkoutUrl);
      } else {
        toast.success(`Funding initiated — reference ${res.payment.reference}`);
      }
      reloadHome();
      load();
    } catch (e) {
      toast.error(customerError(e, "We couldn't start your wallet top-up. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Card><CardContent className="flex items-center justify-between p-4">
        <div><p className="text-xs text-muted-foreground">Wallet balance (separate from data bundles)</p><p className="text-2xl font-bold text-emerald-700">{naira(home?.wallet.balanceNaira ?? 0, false)}</p></div>
        <div className="w-48 space-y-2">
          <Label htmlFor="fund-amount">Amount (min ₦100)</Label>
          <Input id="fund-amount" type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount ₦ (min 100)" min={100} />
          <Label htmlFor="fund-provider">Payment method</Label>
          <Select value={provider} onValueChange={(value) => setProvider(value as "FLUTTERWAVE" | "OPAY")}>
            <SelectTrigger id="fund-provider"><SelectValue placeholder="Choose payment method" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="FLUTTERWAVE">Flutterwave (card and supported channels)</SelectItem>
              <SelectItem value="OPAY">OPay app</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-[11px] text-muted-foreground">
            {provider === "OPAY"
              ? "OPay opens its hosted cashier and can hand off to the installed OPay app. Amount and reference are prefilled."
              : "Continue to Flutterwave's secure hosted checkout."}
          </p>
          <Button className="w-full bg-emerald-600 hover:bg-emerald-700" disabled={busy || !amount} onClick={fund}>{busy ? "Starting..." : "Fund wallet"}</Button>
          {/* Sweep round 3 (deepening): the on-screen ledger is the newest-50
              preview; this exports the deep history (capped 366-day window) as
              a CSV the bank reconciliation can use. */}
          <a href="/api/mobile/wallet/statement" download className="block">
            <Button variant="outline" className="w-full"><Download className="mr-1.5 h-4 w-4" /> Statement (CSV)</Button>
          </a>
        </div>
      </CardContent></Card>
      <p className="text-sm font-semibold">Recent payments</p>
      {paymentsError ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load your payment history." />
          <Button variant="outline" onClick={load}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : payments === null ? (
        <Spinner label="Loading payments..." />
      ) : (
        <>
          <ul className="space-y-1.5">
            {/* preview only — the full history (dates, purpose, failure reasons, cap
                disclosure) lives in the Payments tab, matching the mobile app's
                dedicated payments screen (UI-UX §6.13) */}
            {payments.slice(0, 3).map((p) => (
              <li key={p.id} className="flex items-center justify-between rounded-lg border bg-white px-3 py-2 text-sm">
                <span>{p.reference} · {humanize(p.provider)}<span className="block text-xs text-muted-foreground">{fmtStamp(p.initiatedAt)}</span></span>
                <span className="flex items-center gap-2 tabular-nums">{naira(p.amountNaira, false)} <StatusBadge status={p.status} /></span>
              </li>
            ))}
            {payments.length === 0 ? <li className="text-sm text-muted-foreground">No payments yet.</li> : null}
          </ul>
          {payments.length > 3 ? (
            <Button variant="outline" size="sm" onClick={() => go("payments")}>
              <ReceiptText className="mr-1.5 h-4 w-4" /> View {paymentsTruncated ? `the most recent ${payments.length}` : `all ${payments.length}`} payments
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}

type TicketRow = {
  id: string; reference: string; subject: string; category: string; status: string;
  priority: string; createdAt: string; resolvedAt: string | null; lastMessage: string | null;
};
type TicketThreadMessage = { id: string; authorType: string; authorName: string; body: string; createdAt: string };
type TicketDetail = {
  ticket: { id: string; reference: string; subject: string; category: string; status: string; priority: string; createdAt: string; resolvedAt: string | null };
  messages: TicketThreadMessage[];
  // §34 round 3: the route caps the thread at the newest 200 messages — when
  // older replies exist the receipt must say so, never show a clipped thread
  // as complete.
  truncated?: boolean;
};

function PortalSupport() {
  const [tickets, setTickets] = useState<TicketRow[] | null>(null);
  const [ticketsError, setTicketsError] = useState(false);
  const [ticketsTruncated, setTicketsTruncated] = useState(false);
  const [subject, setSubject] = useState("");
  const [category, setCategory] = useState("CONNECTIVITY");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  // Ticket detail (conversation thread) — one open ticket at a time, fetched on
  // demand and refetched after every reply: live data, never a snapshot.
  const [openId, setOpenId] = useState<string | null>(null);
  const openIdRef = useRef<string | null>(null); // synchronous guard against out-of-order detail responses
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    // all setState happens after the await — a mount effect calling this has no
    // synchronous setState in its body (react-hooks/set-state-in-effect clean);
    // the visible list stays up during refetch instead of flickering to a spinner
    // (see the load() comment above).
    try {
      const d = await api<{ tickets: TicketRow[]; truncated?: boolean }>("/api/mobile/support");
      setTickets(d.tickets);
      setTicketsTruncated(d.truncated === true);
      setTicketsError(false);
    } catch {
      setTicketsError(true);
    }
  }, []);
  // setState runs in a promise callback — never synchronously inside the effect
  // body (react-hooks/set-state-in-effect clean; see the load() comment above).
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  const retryLoad = () => { setTickets(null); setTicketsError(false); void load(); };

  const fetchDetail = useCallback(async (id: string) => {
    setDetail(null);
    setDetailError(false);
    try {
      const d = await api<TicketDetail>(`/api/mobile/support/${id}`);
      if (openIdRef.current !== id) return; // user switched tickets meanwhile — drop the stale response
      setDetail(d);
    } catch {
      if (openIdRef.current !== id) return;
      setDetailError(true);
    }
  }, []);

  const toggleTicket = (id: string) => {
    if (openId === id) {
      openIdRef.current = null;
      setOpenId(null);
      setDetail(null);
      setDetailError(false);
      return;
    }
    openIdRef.current = id;
    setOpenId(id);
    void fetchDetail(id);
  };

  const send = async () => {
    if (!detail || !reply.trim() || sending) return;
    setSending(true);
    try {
      await post(`/api/mobile/support/${detail.ticket.id}`, { body: reply.trim() });
      toast.success("Reply sent to support");
      setReply("");
      await fetchDetail(detail.ticket.id); // refetch — the thread must show what the server accepted
      load(); // refresh list previews (latest-message snippet)
    } catch (e) {
      toast.error(customerError(e, "We couldn't send your reply. Please try again."));
    } finally {
      setSending(false);
    }
  };

  const create = async () => {
    setBusy(true);
    try {
      await post("/api/mobile/support", { subject, category, description: body });
      toast.success("Ticket created — our support team has an SLA clock on it");
      setSubject(""); setBody("");
      load();
    } catch (e) {
      toast.error(customerError(e, "We couldn't create your support request. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Card><CardContent className="space-y-3 p-4">
        <p className="text-sm font-semibold">Raise a support ticket</p>
        <div><Label htmlFor="ticket-subject">Subject</Label><Input id="ticket-subject" value={subject} onChange={(e) => setSubject(e.target.value)} /></div>
        <div><Label htmlFor="ticket-category">Category</Label>
          <Select value={category} onValueChange={setCategory}>
            <SelectTrigger id="ticket-category"><SelectValue /></SelectTrigger>
            <SelectContent>{["CONNECTIVITY", "BILLING", "ACCOUNT", "INSTALLATION", "COMPLAINT", "OTHER"].map((c) => <SelectItem key={c} value={c}>{c.toLowerCase()}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <div><Label htmlFor="ticket-body">Describe the issue</Label><Input id="ticket-body" value={body} onChange={(e) => setBody(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") create(); }} /></div>
        <Button className="bg-emerald-600 hover:bg-emerald-700" disabled={busy || !subject.trim() || !body.trim()} onClick={create}><Send className="h-4 w-4" /> {busy ? "Sending..." : "Submit ticket"}</Button>
      </CardContent></Card>
      <p className="text-sm font-semibold">My tickets</p>
      {ticketsError ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load your tickets." />
          <Button variant="outline" onClick={retryLoad}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : tickets === null ? (
        <Spinner label="Loading tickets..." />
      ) : (
        <>
          <ul className="space-y-1.5">
            {tickets.map((t) => (
              <li key={t.id}>
                <button onClick={() => toggleTicket(t.id)} aria-expanded={openId === t.id}
                  className={`w-full rounded-lg border bg-white px-3 py-2 text-left text-sm transition-colors hover:bg-slate-50 ${openId === t.id ? "border-emerald-300 ring-1 ring-emerald-200" : ""}`}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="min-w-0">
                      <b>{t.reference}</b> — {t.subject}
                      <span className="block text-xs text-muted-foreground">{humanize(t.category)} · opened {fmtStamp(t.createdAt)}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <StatusBadge status={t.priority} /><StatusBadge status={t.status} />
                      {openId === t.id ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
                    </span>
                  </span>
                  {t.lastMessage ? <span className="mt-1 block truncate text-xs text-muted-foreground">Latest: {t.lastMessage}</span> : null}
                </button>
                {openId === t.id ? (
                  <div className="mt-1.5 rounded-lg border border-emerald-200 bg-slate-50/80 p-3">
                    {detailError ? (
                      <div className="space-y-2">
                        <ErrorNote message="Couldn't load the conversation." />
                        <Button variant="outline" size="sm" onClick={() => fetchDetail(t.id)}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
                      </div>
                    ) : detail === null ? (
                      <Spinner label="Loading conversation..." />
                    ) : (
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <StatusBadge status={detail.ticket.category} />
                          <StatusBadge status={detail.ticket.priority} />
                          <StatusBadge status={detail.ticket.status} />
                          {detail.ticket.resolvedAt ? <span>resolved {fmtStamp(detail.ticket.resolvedAt)}</span> : null}
                        </div>
                        {detail.messages.length === 0 ? (
                          <p className="text-sm text-muted-foreground">No messages yet.</p>
                        ) : (
                          <div className="space-y-2">
                            {detail.truncated ? (
                              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-800">
                                Showing the newest {detail.messages.length} messages — older replies exist in the full thread but are not shown here.
                              </p>
                            ) : null}
                            {detail.messages.map((m) => {
                              const mine = m.authorType === "CUSTOMER";
                              const system = m.authorType === "SYSTEM";
                              return (
                                <div key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                                  <div className={`max-w-[80%] rounded-xl border px-3 py-2 text-sm ${mine ? "border-emerald-300 bg-emerald-600 text-white" : system ? "border-sky-200 bg-sky-50 text-sky-900" : "border-slate-200 bg-white"}`}>
                                    <p className="whitespace-pre-wrap break-words">{m.body}</p>
                                    <p className={`mt-1 text-[10px] ${mine ? "text-emerald-100" : "text-muted-foreground"}`}>
                                      {mine ? "You" : m.authorName} · {fmtStamp(m.createdAt)}
                                    </p>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {(detail.ticket.status === "RESOLVED" || detail.ticket.status === "CLOSED") ? (
                          <p className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-muted-foreground">
                            This ticket is marked {detail.ticket.status.toLowerCase()}. You can still reply — support will see it — but the status only changes when the team reopens it.
                          </p>
                        ) : null}
                        <div className="space-y-2">
                          <Textarea
                            id="ticket-reply"
                            value={reply}
                            onChange={(e) => setReply(e.target.value)}
                            placeholder="Reply to support…"
                            maxLength={4000}
                            rows={3}
                          />
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] text-muted-foreground">{reply.length}/4000</span>
                            <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700" disabled={sending || !reply.trim()} onClick={send}>
                              <Send className="h-4 w-4" /> {sending ? "Sending..." : "Send reply"}
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ) : null}
              </li>
            ))}
            {tickets.length === 0 ? <li className="text-sm text-muted-foreground">No tickets yet.</li> : null}
          </ul>
          {ticketsTruncated ? (
            <p className="text-xs text-muted-foreground">Showing the most recent 100 tickets — older tickets exist but are not listed here.</p>
          ) : null}
        </>
      )}
    </div>
  );
}

type PaymentHistoryRow = {
  id: string;
  reference: string; amountNaira: number; provider: string; status: string; purpose: string;
  failureReason: string | null; initiatedAt: string; confirmedAt: string | null;
};

type PaymentReceipt = {
  payment: {
    id: string; reference: string; provider: string; providerRef: string | null;
    amountNaira: number; currency: string; purpose: string; status: string;
    failureReason: string | null; initiatedAt: string; confirmedAt: string | null; accountNumber: string;
    linkedToWallet?: boolean;
  };
  ledger: { reference: string; direction: string; amountNaira: number; type: string; note: string | null; createdAt: string }[];
  // §34 round 3: the receipt's ledger window is capped — disclose when rows
  // exist beyond the cap instead of silently under-showing.
  ledgerTruncated?: boolean;
};

function PortalPayments() {
  const [payments, setPayments] = useState<PaymentHistoryRow[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState(false);
  // Sweep round 3 (deepening — “detail ticket and payment history”): each
  // payment expands into a full receipt — provider reference, timestamps,
  // purpose, honest failure reason and the wallet ledger rows that prove where
  // the money landed (settlement / refund rows for THIS payment only).
  const [openId, setOpenId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<PaymentReceipt | null>(null);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);

  const load = useCallback(async () => {
    // all setState after the await — mount-effect safe (see PortalSupport)
    try {
      const d = await api<{ payments: PaymentHistoryRow[]; truncated?: boolean }>("/api/mobile/payments");
      setPayments(d.payments);
      setTruncated(d.truncated === true);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);
  // Same promise-callback discipline as PortalSupport: the effect body itself
  // performs no synchronous setState.
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  const retryLoad = () => { setPayments(null); setError(false); void load(); };

  const openReceipt = async (id: string) => {
    if (openId === id) { setOpenId(null); setReceipt(null); return; }
    setOpenId(id);
    setReceipt(null);
    setReceiptError(null);
    setReceiptLoading(true);
    try {
      const d = await api<PaymentReceipt>(`/api/mobile/payments/${id}`);
      setReceipt(d);
    } catch (e) {
      setReceiptError(customerError(e, "We couldn't load this receipt right now. Please try again."));
    } finally {
      setReceiptLoading(false);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <p className="text-sm font-semibold">Payment history</p>
        <p className="text-xs text-muted-foreground">Every wallet funding and purchase with its provider reference and outcome (UI-UX §6.13) — receipts, not wallet ledger entries.</p>
      </div>
      {error ? (
        <div className="space-y-2">
          <ErrorNote message="Couldn't load your payment history." />
          <Button variant="outline" onClick={retryLoad}><RefreshCcw className="mr-1.5 h-4 w-4" /> Retry</Button>
        </div>
      ) : payments === null ? (
        <Spinner label="Loading payments..." />
      ) : payments.length === 0 ? (
        <EmptyState title="No payments yet" hint="Wallet funding and purchases will appear here." />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {payments.length} payment{payments.length === 1 ? "" : "s"} shown
            {/* cap honesty: the endpoint serves the newest 50 and flags the cut — never present a truncated list as complete */}
            {truncated ? " — only the most recent 50 are listed; older payments exist but are not shown." : " — that's your complete payment history."}
          </p>
          <ul className="space-y-1.5">
            {payments.map((p) => {
              const awaiting = p.status === "INITIATED" || p.status === "PENDING";
              const open = openId === p.id;
              return (
                <li key={p.reference} className="rounded-lg border bg-white px-3 py-2 text-sm">
                  <button type="button" className="w-full text-left" onClick={() => void openReceipt(p.id)} aria-expanded={open}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0">
                        <code className="font-mono text-[13px] text-slate-700">{p.reference}</code>
                        <span className="block text-xs text-muted-foreground">
                          {humanize(p.provider)} · {humanize(p.purpose)} · initiated {fmtStamp(p.initiatedAt)}
                          {p.confirmedAt ? ` · confirmed ${fmtStamp(p.confirmedAt)}` : awaiting ? " · awaiting provider confirmation" : ""}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2 tabular-nums">{naira(p.amountNaira, false)} <StatusBadge status={p.status} /> {open ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}</span>
                    </div>
                    {p.failureReason ? <p className="mt-1 text-xs text-red-600">Failed: {p.failureReason}</p> : null}
                  </button>
                  {open ? (
                    <div className="mt-2 space-y-2 rounded-lg border bg-slate-50 p-3 text-xs">
                      {receiptLoading ? (
                        <Spinner label="Loading receipt..." />
                      ) : receiptError ? (
                        <ErrorNote message={receiptError} />
                      ) : receipt && receipt.payment.reference === p.reference ? (
                        <>
                          <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                            <span className="text-muted-foreground">Provider reference</span><span className="font-mono">{receipt.payment.providerRef ?? "—"}</span>
                            <span className="text-muted-foreground">Account</span><span>{receipt.payment.accountNumber}</span>
                            <span className="text-muted-foreground">Currency</span><span>{receipt.payment.currency}</span>
                            <span className="text-muted-foreground">Purpose</span><span>{humanize(receipt.payment.purpose)}</span>
                            <span className="text-muted-foreground">Initiated</span><span>{fmtStamp(receipt.payment.initiatedAt)}</span>
                            <span className="text-muted-foreground">Confirmed</span><span>{receipt.payment.confirmedAt ? fmtStamp(receipt.payment.confirmedAt) : "not yet"}</span>
                            <span className="text-muted-foreground">Status</span><span><StatusBadge status={receipt.payment.status} /></span>
                          </div>
                          {receipt.payment.failureReason ? <p className="text-red-600">Provider note: {receipt.payment.failureReason}</p> : null}
                          {receipt.ledger.length > 0 ? (
                            <div className="space-y-1">
                              <p className="font-semibold text-slate-700">Wallet ledger rows for this payment</p>
                              {receipt.ledgerTruncated ? (
                                <p className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-amber-800">
                                  Showing the first {receipt.ledger.length} rows — more ledger entries exist for this payment.
                                </p>
                              ) : null}
                              <ul className="space-y-1">
                                {receipt.ledger.map((l) => (
                                  <li key={l.reference} className="flex items-center justify-between gap-2 rounded border bg-white px-2 py-1">
                                    <span className="font-mono">{l.reference}</span>
                                    <span className="text-muted-foreground">{l.direction === "CREDIT" ? "+" : "−"}{naira(l.amountNaira, false)} · {humanize(l.type)} · {fmtStamp(l.createdAt)}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : (
                            <p className="text-muted-foreground">{receipt.payment.purpose.startsWith("VOUCHER_PURCHASE")
                              ? "This was a direct voucher purchase — the payment settled without touching a wallet balance, so no wallet ledger rows exist for it. Your voucher code is the proof of value."
                              : receipt.payment.linkedToWallet === false
                                ? "This payment is not linked to a wallet record — it was recorded before wallet-linked receipts existed, so no ledger rows can be shown for it."
                                : "No wallet ledger row yet — funding settlements and refunds appear here."}</p>
                          )}
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
