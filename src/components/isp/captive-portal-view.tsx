"use client";

// MyWorldConnect captive portal (BRD "public hotspot access") — the page an
// unauthenticated hotspot visitor lands on when the NAS (MikroTik hotspot /
// CoovaChilli) intercepts her browser and redirects here with ?nas=&mac=&ip=
// (&uamip=&uamport= for chilli). Flow: voucher code in → /api/hotspot/connect
// activates the code against the device's walk-in service → the portal hands
// the client back to the NAS with the code as credentials → the NAS does the
// real RADIUS Access-Request (FreeRADIUS → /api/aaa/radius/authorize).
//
// Public surface discipline (adversarial sweeps): no staff/session state, no
// wholesale or margin data on the plan board, lifecycle failures render as
// explained messages (never silent blanks), and every fetch follows the
// tri-state loading / error+retry / empty contract used across the platform.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, post } from "@/lib/client";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { normalizeHotspotClientMac } from "@/lib/hotspot-mac";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { formatVoucherCodeInputWithCaret } from "@/lib/voucher-format";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Spinner, ErrorNote } from "@/components/isp/shared";
import {
  Wifi, Clock, Gauge, Database, CircleCheck, CircleAlert, RefreshCcw,
  ArrowRight, Store, ShieldCheck, Ticket, CreditCard, Hourglass, UserPlus,
  Copy, Check, XCircle, Search, LogIn, Megaphone, ChevronLeft, ChevronRight, History,
} from "lucide-react";

type PlanRow = {
  code: string; name: string; category: string; priceNaira: number;
  speedDownMbps: number | null; speedUpMbps: number | null; dataGb: number | null; validityLabel: string;
  isSocial?: boolean; apps?: string[];
  /** Walk-in promo folded into this row by the server — the checkout will charge exactly priceNaira. */
  promo?: { code: string; name: string; discountLabel: string; originalPriceNaira: number; priceNaira: number } | null;
};

/** Active walk-in promotion banner row (server-projected, buyer-safe). */
type WalkinPromoBanner = {
  code: string; name: string; description: string | null;
  discountLabel: string | null; bonusGb: number | null; planCodes: string[];
};

type DeviceStatus = {
  online: boolean;
  authenticated: boolean;
  pendingAccounting?: boolean;
  subscription: {
    reference: string; product: string; productCode: string; status: string;
    expiryTime: string | null; daysRemaining: number | null;
    allowanceMb: number | null; remainingMb: number | null;
    usedMb: number; downloadUsedMb: number; uploadUsedMb: number;
    promoDataMb: number; promoDataUsedMb: number;
    rolloverMb: number; rolloverUsedMb: number;
    speed: { downKbps: number | null; upKbps: number | null };
  } | null;
  dailyUsage?: {
    days: { day: string; downMb: number; upMb: number }[];
    truncated: boolean; timeZone: string; derivedNote: string;
  };
};

type Receipt = {
  outcome: "REDEEM" | "RECONNECT";
  message: string; reconnected: boolean; code: string; device: string;
  subscriptionReference: string | null;
  portalAccessAvailable?: boolean;
  plan: {
    product: string; priceNaira: number; validityLabel: string;
    speedDownMbps: number | null; speedUpMbps: number | null; dataGb: number | null; expiresAt: string | null;
  } | null;
  redirect: { adapter: "MIKROTIK" | "CHILLI" | "NONE"; url: string | null };
};

type PortalParams = { mac: string | null; ip: string | null; nas: string | null; dst: string | null; uamip: string | null; uamport: string | null; chapIdHex: string | null; chapChallengeHex: string | null };

type PurchaseStart = {
  reference: string; token: string; provider: string;
  providerMode: "LIVE" | "TEST" | "SIMULATED";
  checkoutUrl: string | null; amountNaira: number;
  plan: { code: string; name: string; validityLabel: string };
  device: string;
};

type PurchasePoll = {
  status: "PENDING" | "INITIATED" | "SUCCESSFUL" | "FAILED" | "EXPIRED" | "REVERSED" | "REFUND_PENDING" | "REFUNDED";
  provider: string; providerMode: string; plan: string; amountNaira: number;
  code?: string; failureReason?: string; message?: string;
};

type RegisterResult = {
  accountNumber: string;
  device: string | null; linked: boolean; provisioned: boolean;
  verificationRequired: boolean; devVerificationCode?: string;
  delivery?: { channel: string; to: string; sent: boolean; detail: string }[];
};

const naira = (v: number) => `₦${v.toLocaleString("en-NG")}`;
const fmtWhen = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleString() : "—";
const customerError = (error: unknown, fallback: string): string => {
  const message = typeof error === "string" ? error.trim() : error instanceof Error ? error.message.trim() : "";
  if (/challenge.*(missing|not provide|invalid)|chap/i.test(message)) {
    return "Your Wi-Fi login page needs to be refreshed. Please disconnect and reconnect to myWorldConnect Wi-Fi, then try again. Your voucher has not been used.";
  }
  if (/couldn't identify your device|device.*not.*identified/i.test(message)) {
    return "We couldn't recognise this device. Please reconnect to the myWorldConnect Wi-Fi and open this page again.";
  }
  if (/voucher.*(already|used)|already.*voucher/i.test(message)) {
    return "This voucher has already been used. If you paid for it and still cannot connect, please contact support.";
  }
  if (/voucher.*(expired|expiry)/i.test(message)) {
    return "This voucher has expired. Please get a new voucher from an authorised myWorldConnect agent.";
  }
  if (/voucher.*(not found|unknown|invalid)|code.*(not found|invalid)/i.test(message)) {
    return "We couldn't find that voucher. Please check the code on your receipt and try again.";
  }
  if (/not sold|not ready/i.test(message)) {
    return "This voucher is not ready to use yet. Please check with the agent who sold it to you.";
  }
  if (/rate.?limit|too many/i.test(message)) {
    return "You've tried too many times. Please wait a minute and try again.";
  }
  if (!message || /^[A-Z][A-Z0-9_]{2,}$/.test(message) ||
      /prisma|database|sql|stack trace|internal server error|radius|routeros|mikrotik|nas|chap|subscription reference|device identity/i.test(message)) {
    return fallback;
  }
  return message;
};
const displayMac = (mac: string | null | undefined) => mac?.trim().replace(/-/g, ":").toUpperCase() || null;
/**
 * /hotspot → /portal sign-in link style — the "existing customer" exit from
 * the captive portal. Every surface that used to MENTION the customer portal
 * in prose (Code tab note, Account tab, both register-result branches) now
 * carries a real anchor, so an already-registered visitor reaches the actual
 * login page (/portal) instead of re-registering or hunting for the URL.
 */
const portalLinkClass = "font-medium text-sky-700 underline underline-offset-2 hover:text-sky-800";

/**
 * Plan search (every term must match): name, category, validity label, price
 * and the speed/data numbers all count — a buyer can find "2gb", "night",
 * "500" or "weekly" with the same box.
 */
function planMatches(p: PlanRow, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const hay = [
    p.name, p.category, p.validityLabel,
    p.priceNaira.toLocaleString("en-NG"),
    p.dataGb ? `${p.dataGb}gb` : "",
    p.speedDownMbps ? `${p.speedDownMbps}mbps` : "",
    p.speedUpMbps ? `${p.speedUpMbps}mbps` : "",
  ].join(" ").toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/**
 * BR-044: where the verification code actually went (masked recipients from the
 * API's delivery summary). Returns "" when no leg succeeded — the caller then
 * shows the honest "could not deliver" copy instead of pretending it was sent.
 */
function otpDestination(delivery?: { channel: string; to: string; sent: boolean }[]): string {
  const ok = (delivery ?? []).filter((d) => d.sent);
  if (!ok.length) return "";
  return ok.map((d) => `${d.channel === "WHATSAPP" ? "WhatsApp" : "email"} ${d.to}`).join(" and ");
}

function parsePortalParams(): PortalParams {
  const sp = new URLSearchParams(window.location.search);
  const g = (k: string) => sp.get(k);
  return { mac: g("mac"), ip: g("ip"), nas: g("nas"), dst: g("dst"), uamip: g("uamip"), uamport: g("uamport"), chapIdHex: g("chapIdHex"), chapChallengeHex: g("chapChallengeHex") };
}

/** Buyer context left in the URL by the provider's return leg (pay=ref & ptok=token). */
function parsePurchaseReturn(): { reference: string; token: string } | null {
  const sp = new URLSearchParams(window.location.search);
  const reference = sp.get("pay");
  const token = sp.get("ptok");
  return reference && token && /^PAY-[0-9]{6}$/.test(reference) && /^[0-9a-f]{32}$/.test(token)
    ? { reference, token }
    : null;
}

// Sweep round 3 — refresh resilience: an in-flight purchase used to live only
// in React state, so a page refresh mid-checkout lost the ref+token pair (the
// buyer then re-paid from scratch while her first payment stayed pending).
// The active purchase is mirrored in sessionStorage; the return leg (pay/ptok)
// still wins when present.
const PENDING_PURCHASE_KEY = "hfx-portal-purchase";

function savePendingPurchase(p: { reference: string; token: string; label: string } | null): void {
  try {
    if (p) sessionStorage.setItem(PENDING_PURCHASE_KEY, JSON.stringify(p));
    else sessionStorage.removeItem(PENDING_PURCHASE_KEY);
  } catch {
    /* private mode — poll resume degrades to the provider return leg */
  }
}

function readPendingPurchase(): { reference: string; token: string; label: string } | null {
  try {
    const raw = sessionStorage.getItem(PENDING_PURCHASE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { reference?: string; token?: string; label?: string };
    if (!v.reference || !v.token || !/^PAY-[0-9]{6}$/.test(v.reference) || !/^[0-9a-f]{32}$/.test(v.token)) return null;
    return { reference: v.reference, token: v.token, label: v.label?.slice(0, 80) || "Your plan" };
  } catch {
    return null;
  }
}

// Sponsored strip (RUNBOOK §43) — the captive portal's CAPTIVE_PORTAL ad
// surface, the last of the three BR-042 web/app surfaces to get a real
// consumer. Honesty rules carried from the /portal AdSlot: nothing renders
// unless /api/ads/captive returns a servable creative (the endpoint enforces
// placement ACTIVE · campaign LIVE · advertiser ACTIVE · window · budget —
// and is untargeted, because a walk-in visitor carries no customer context);
// the impression is counted only by fetching the tracking pixel once the
// banner is actually shown (ad-blocked viewers never bill); clicks go through
// the platform redirect tracker; a serving outage renders as silence, never
// as a broken portal.
type CaptiveAd = {
  placementId: string;
  campaignId: string;
  title: string;
  body: string | null;
  imageUrl: string | null;
  impressionUrl: string;
  clickUrl: string | null;
};

type CaptiveServe = { ads: CaptiveAd[]; reason: string };

// Rotation cadence: slow enough to read a headline, fast enough that a
// walk-in waiting to type a code sees more than one sponsor.
const AD_ROTATE_MS = 6000;

function CaptiveAdSlider() {
  const [ads, setAds] = useState<CaptiveAd[]>([]);
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const countedRef = useRef<Set<string>>(new Set());
  const touchX = useRef<number | null>(null);

  useEffect(() => {
    let dead = false;
    api<CaptiveServe>("/api/ads/captive")
      .then((d) => { if (!dead && Array.isArray(d.ads)) setAds(d.ads); })
      .catch(() => { /* silent — an ad outage must never break the portal */ });
    return () => { dead = true; };
  }, []);

  const count = ads.length;
  const go = useCallback((n: number) => {
    if (count > 0) setIdx(((n % count) + count) % count);
  }, [count]);

  // Auto-advance — pauses while the visitor is actually interacting
  // (hover / focus / touch), so reading a creative never loses the slide.
  useEffect(() => {
    if (paused || count < 2) return;
    const t = setInterval(() => setIdx((i) => (i + 1) % count), AD_ROTATE_MS);
    return () => clearInterval(t);
  }, [paused, count]);

  // Impression counting: fetch the 1x1 pixel once per placement actually
  // shown (ad-blocked viewers never bill). The serve endpoint never counts
  // by itself, so an ad that never renders is an ad that never bills.
  useEffect(() => {
    const ad = ads[idx];
    if (ad && !countedRef.current.has(ad.placementId)) {
      countedRef.current.add(ad.placementId);
      fetch(ad.impressionUrl, { cache: "no-store" }).catch(() => { });
    }
  }, [ads, idx]);

  if (!count) return null;
  const ad = ads[idx];
  return (
    <div
      role="region"
      aria-roledescription="carousel"
      aria-label="Sponsored promotions"
      className="relative overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-md shadow-sky-100"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onTouchStart={(e) => { touchX.current = e.touches[0].clientX; setPaused(true); }}
      onTouchEnd={(e) => {
        if (touchX.current !== null && count > 1) {
          const dx = e.changedTouches[0].clientX - touchX.current;
          if (Math.abs(dx) > 40) go(idx + (dx < 0 ? 1 : -1));
        }
        touchX.current = null;
        setPaused(false);
      }}
    >
      <div className="relative">
        {ad.imageUrl ? (
          <img src={ad.imageUrl} alt={ad.title} className="aspect-video w-full object-cover" />
        ) : (
          <div className="flex h-32 items-center justify-center bg-gradient-to-br from-sky-100 to-cyan-100 sm:h-36">
            <Megaphone className="h-10 w-10 text-sky-400" />
          </div>
        )}
        <Badge variant="outline" className="absolute left-3 top-3 z-10 border-white/40 bg-black/40 text-[10px] uppercase tracking-wide text-white backdrop-blur">
          Sponsored
        </Badge>
        {count > 1 ? (
          <>
            <button type="button" aria-label="Previous ad" onClick={() => go(idx - 1)}
              className="absolute left-2 top-1/2 z-10 -translate-y-1/2 rounded-full bg-white/75 p-1.5 text-slate-700 shadow transition-colors hover:bg-white">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button type="button" aria-label="Next ad" onClick={() => go(idx + 1)}
              className="absolute right-2 top-1/2 z-10 -translate-y-1/2 rounded-full bg-white/75 p-1.5 text-slate-700 shadow transition-colors hover:bg-white">
              <ChevronRight className="h-4 w-4" />
            </button>
          </>
        ) : null}
      </div>
      {/* Caption bar BELOW the image: banner creatives carry their own in-image
          headline, so overlaying component text on top of it would collide —
          the white bar keeps both readable for image and text-only ads. */}
      <div className="space-y-1 px-3 py-2.5">
        <p className="text-sm font-semibold text-slate-800">{ad.title}</p>
        {ad.body ? <p className="line-clamp-2 text-xs text-muted-foreground">{ad.body}</p> : null}
        {ad.clickUrl ? (
          <a href={ad.clickUrl} target="_blank" rel="noopener noreferrer sponsored"
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 underline underline-offset-2 hover:text-sky-800">
            Learn more <Megaphone className="h-3 w-3" />
          </a>
        ) : null}
      </div>
      {count > 1 ? (
        <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {idx + 1} / {count}
          </span>
          <div className="flex justify-center gap-1.5">
            {ads.map((a, i) => (
              <button key={a.placementId} type="button" aria-label={`Go to ad ${i + 1} of ${count}`}
                onClick={() => go(i)}
                className={`h-1.5 rounded-full transition-all ${
                  i === idx ? "w-5 bg-sky-600" : "w-1.5 bg-slate-300 hover:bg-slate-400"
                }`} />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default function CaptivePortalView() {
  const [params, setParams] = useState<PortalParams | null>(null);
  const [plans, setPlans] = useState<{ loading: boolean; error: string | null; data: PlanRow[] | null; promos: WalkinPromoBanner[] }>({ loading: true, error: null, data: null, promos: [] });
  const [status, setStatus] = useState<{ loading: boolean; data: DeviceStatus | null }>({ loading: false, data: null });
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [mode, setMode] = useState<"code" | "buy" | "account">("code");
  const [code, setCode] = useState("");
  const [rebindClaimCode, setRebindClaimCode] = useState("");
  const [rebindClaimBusy, setRebindClaimBusy] = useState(false);
  const [rebindClaimMessage, setRebindClaimMessage] = useState<string | null>(null);
  const [rebindClaimError, setRebindClaimError] = useState<string | null>(null);
  const [planSel, setPlanSel] = useState<string>("");
  // Plan search on both surfaces that show plans: the buy-tab picker (replaces
  // the raw <select> dropdown, which could not be searched once the board
  // grew past a handful of plans) and the "Plans you can buy as codes" board.
  const [buyQuery, setBuyQuery] = useState("");
  const [boardQuery, setBoardQuery] = useState("");
  // Portal self-registration (§25): the walk-in creates a real account and the
  // device links to it in the same request.
  const [regName, setRegName] = useState("");
  const [regEmail, setRegEmail] = useState("");
  const [regPhone, setRegPhone] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regResult, setRegResult] = useState<RegisterResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Optional walk-in promo code — cleared after a failed purchase attempt so
  // the buyer can continue at the normal price without hunting the field.
  const [promoInput, setPromoInput] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const receiptRef = useRef<HTMLDivElement | null>(null);
  // Try the saved HttpOnly reconnect credential once for each captive-portal
  // challenge. The credential itself is never read by browser JavaScript.
  const autoReconnectAttempted = useRef(false);
  const manualConnectStarted = useRef(false);
  // Online purchase: the active payment being watched (ref+token pair), the
  // human-readable poll phase, and a hard stop after ~2 minutes of waiting.
  const [purchase, setPurchase] = useState<{ reference: string; token: string; label: string } | null>(null);
  const [payPhase, setPayPhase] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pollNonce, setPollNonce] = useState(0); // bumped by "Check payment again"
  const pollTries = useRef(0);
  const pollErrors = useRef(0);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Require a valid unicast MAC from the captive-portal NAS redirect.
  // Browsers cannot discover a Wi-Fi MAC independently; missing context fails closed.
  const deviceMac = normalizeHotspotClientMac(params?.mac);
  const deviceMacAvailable = Boolean(deviceMac);
  // Without a MAC, keep account registration available but force the account tab.
  const activeMode = deviceMacAvailable ? mode : "account";

  // NAS params come from the redirect URL — read them once on the client.
  // A provider return leg (?pay=&ptok=) re-opens the page AFTER checkout and
  // resumes the poll right here — the buyer never re-picks her plan. Without a
  // return leg (hosted-checkout loss, refresh mid-payment) the mirrored
  // sessionStorage entry resumes the same poll.
  useEffect(() => {
    setParams(parsePortalParams());
    const back = parsePurchaseReturn();
    if (back) {
      const restored = { reference: back.reference, token: back.token, label: "Your plan" };
      setPurchase(restored);
      setMode("buy");
      savePendingPurchase(restored);
    } else {
      const saved = readPendingPurchase();
      if (saved) {
        setPurchase(saved);
        setMode("buy");
      }
    }
  }, []);

  // RouterOS redirects unauthenticated clients with a one-use CHAP challenge.
  // The server reads the HttpOnly cookie, revalidates subscription/device/NAS
  // binding, and returns only a challenge-bound response.
  useEffect(() => {
    if (
      !normalizeHotspotClientMac(params?.mac) || !params?.nas || !params.chapIdHex || !params.chapChallengeHex ||
      autoReconnectAttempted.current
    ) return;
    autoReconnectAttempted.current = true;
    void (async () => {
      try {
        const handback = await post<{
          actionUrl: string; username: string; password: string; dst: string; popup: string;
        }>("/api/hotspot/mikrotik/reconnect", {
          mac: params?.mac,
          nas: params?.nas,
          dst: params?.dst,
          chapIdHex: params?.chapIdHex,
          chapChallengeHex: params?.chapChallengeHex,
        });
        // Manual voucher entry wins if the customer starts it while this
        // request is in flight. Never submit competing NAS login forms.
        if (manualConnectStarted.current) return;
        const form = document.createElement("form");
        form.method = "POST";
        form.action = handback.actionUrl;
        for (const [name, value] of Object.entries({
          username: handback.username,
          password: handback.password,
          dst: handback.dst,
          popup: handback.popup,
          login: "Connect",
        })) {
          const field = document.createElement("input");
          field.type = "hidden";
          field.name = name;
          field.value = value;
          form.appendChild(field);
        }
        document.body.appendChild(form);
        form.submit();
      } catch {
        // Missing cookie is normal for a first-time visitor. Leave voucher
        // login and verified-account recovery available as fallbacks.
      }
    })();
  }, [params]);

  const loadPlans = useCallback(async () => {
    setPlans({ loading: true, error: null, data: null, promos: [] });
    try {
      // ?nas= lets the board show location-scoped walk-in promos — the same
      // NAS context checkout evaluates, so banner and checkout always agree.
      const nas = new URLSearchParams(window.location.search).get("nas");
      const d = await api<{ plans: PlanRow[]; promos: WalkinPromoBanner[] }>(`/api/hotspot/plans${nas ? `?nas=${encodeURIComponent(nas)}` : ""}`);
      setPlans({ loading: false, error: null, data: d.plans, promos: d.promos ?? [] });
    } catch (err) {
      setPlans({ loading: false, error: customerError(err, "We couldn't load the available plans. Please try again."), data: null, promos: [] });
    }
  }, []);

  const loadStatus = useCallback(async (p: PortalParams) => {
    setStatus((current) => ({ loading: true, data: current.data }));
    try {
      const q = new URLSearchParams();
      if (p.mac) q.set("mac", p.mac);
      if (p.ip) q.set("ip", p.ip);
      if (p.nas) q.set("nas", p.nas);
      const publicStatusRequest = p.mac && p.ip && p.nas
        ? api<{ online: boolean }>(`/api/hotspot/status?${q.toString()}`)
        : Promise.resolve({ online: false });
      const [publicStatus, account] = await Promise.all([
        publicStatusRequest,
        api<DeviceStatus>(`/api/hotspot/account?${q.toString()}`),
      ]);
      setStatus((current) => ({
        loading: false,
        data: {
          ...account,
          online: account.authenticated ? account.online : publicStatus.online,
          ...(current.data?.dailyUsage ? { dailyUsage: current.data.dailyUsage } : {}),
        },
      }));
    } catch {
      setStatus((current) => ({ loading: false, data: current.data }));
    }
  }, []);

  const loadUsageHistory = async () => {
    setHistoryLoading(true);
    setHistoryError(false);
    try {
      const q = new URLSearchParams({ history: "1" });
      if (params?.mac) q.set("mac", params.mac);
      if (params?.nas) q.set("nas", params.nas);
      const d = await api<DeviceStatus>(`/api/hotspot/account?${q.toString()}`);
      if (!d.authenticated) throw new Error("Reconnect session unavailable");
      setStatus((current) => ({
        loading: false,
        data: current.data ? { ...current.data, ...d } : d,
      }));
    } catch {
      setHistoryError(true);
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => { if (params && normalizeHotspotClientMac(params.mac)) { loadPlans(); loadStatus(params); } }, [params, loadPlans, loadStatus]);

  const connect = async (codeArg?: string) => {
    const connectionParams = params;
    setError(null);
    if (!connectionParams || !normalizeHotspotClientMac(connectionParams.mac)) {
      setError("We couldn't identify your device. Reconnect to the myWorldConnect Wi-Fi network and reopen the hotspot page.");
      return;
    }
    manualConnectStarted.current = true;
    const theCode = (codeArg ?? code).trim().toUpperCase();
    if (!theCode) return;
    // Do not consume a voucher until a RouterOS CHAP challenge is available.
    // Previously the code was redeemed first, then the missing challenge was
    // detected, leaving the customer activated but unable to log in.
    if (connectionParams?.nas && !connectionParams?.uamip && (!connectionParams?.chapIdHex || !connectionParams?.chapChallengeHex)) {
      setError("The MikroTik hotspot did not provide its CHAP challenge. Reconnect to the Wi-Fi network and try again; your voucher has not been used.");
      return;
    }
    setBusy(true);
    const traceId = crypto.randomUUID();
    const traceHeaders = { "X-MWC-Trace-Id": traceId };
    try {
      const d = await post<Receipt>("/api/hotspot/connect", {
        code: theCode,
        ...(connectionParams ?? {}),
      }, traceHeaders);
      setPurchase(null);
      setPayPhase(null);
      savePendingPurchase(null);
      if (d.redirect.adapter === "MIKROTIK") {
        if (!connectionParams) throw new Error("Missing RouterOS connection parameters; reconnect to the Wi-Fi network and try again.");
        const handback = await post<{ actionUrl: string; username: string; password: string; dst: string; popup: string }>("/api/hotspot/mikrotik/handback", {
          code: theCode,
          mac: connectionParams.mac,
          ip: params?.ip,
          nas: connectionParams.nas,
          dst: connectionParams.dst,
          chapIdHex: connectionParams?.chapIdHex,
          chapChallengeHex: connectionParams?.chapChallengeHex,
        }, traceHeaders);
        const form = document.createElement("form");
        form.method = "POST";
        form.action = handback.actionUrl;
        for (const [name, value] of Object.entries({ username: handback.username, password: handback.password, dst: handback.dst, popup: handback.popup, login: "Connect" })) {
          const field = document.createElement("input");
          field.type = "hidden";
          field.name = name;
          field.value = value;
          form.appendChild(field);
        }
        document.body.appendChild(form);
        form.submit();
        return;
      }
      setReceipt(d);
      setTimeout(() => receiptRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    } catch (err) {
      setError(customerError(err, "We couldn't connect this device. Check your voucher code and Wi-Fi connection, then try again."));
    } finally {
      setBusy(false);
    }
  };

  const redeemDeviceRebindClaim = async () => {
    const claimCode = rebindClaimCode.trim();
    if (!claimCode) return;
    setRebindClaimBusy(true);
    setRebindClaimMessage(null);
    setRebindClaimError(null);
    try {
      const result = await post<{ ok: boolean; message: string }>("/api/hotspot/device-rebind/claim", { claimCode });
      setRebindClaimCode("");
      setRebindClaimMessage(result.message);
      if (params) await loadStatus(params);
    } catch (err) {
      setRebindClaimError(customerError(err, "We couldn't recover this device. Check the one-time code and try again."));
    } finally {
      setRebindClaimBusy(false);
    }
  };

  // Real portals hand the client straight back to the NAS — — auto-redirect so
  // the visitor lands online without a second tap; the button stays as fallback.
  useEffect(() => {
    const url = receipt?.redirect.url;
    if (!url || receipt?.redirect.adapter === "MIKROTIK") return;
    const t = setTimeout(() => { window.location.href = url; }, 2500);
    return () => clearTimeout(t);
  }, [receipt]);

  // Sweep round 3 (DOM open redirect/XSS): the "start browsing" fallback used
  // to navigate to the RAW ?dst= query value — a crafted portal link
  // (?dst=javascript:…) executed when the victim connected and tapped the
  // button. Both the receipt URL and the query fallback now pass the same
  // absolute-http(s)-only guard the server applies to NAS redirects.
  const browsingTarget = receipt?.redirect.adapter === "MIKROTIK"
    ? null
    : safeBrowsingTarget(receipt?.redirect.url) ?? (receipt ? safeBrowsingTarget(params?.dst) : null);

  // Plan search results — one matcher, both surfaces (buy-tab picker + board).
  const buyPlans = (plans.data ?? []).filter((p) => planMatches(p, buyQuery));
  const boardPlans = (plans.data ?? []).filter((p) => planMatches(p, boardQuery));
  const selectedPlan = plans.data?.find((p) => p.code === planSel) ?? null;

  // Live session card: while the device is online, refresh its expiry/plan
  // every 60 s so the countdown stays honest without a manual reload.
  useEffect(() => {
    if (!params || (!status.data?.online && !status.data?.pendingAccounting)) return;
    // A fresh voucher login may take a short moment to produce the NAS
    // Accounting-Start. Poll the lightweight summary more frequently while
    // waiting; once authorized, fall back to the normal 60-second refresh.
    const intervalMs = status.data.pendingAccounting ? 15_000 : 60_000;
    const t = setInterval(() => { void loadStatus(params); }, intervalMs);
    return () => clearInterval(t);
  }, [params, status.data?.online, status.data?.pendingAccounting, loadStatus]);

  // ---- online purchase: initiate at the SERVER price, then watch settlement ----
  const startPurchase = async () => {
    setError(null);
    if (!params || !normalizeHotspotClientMac(params.mac)) {
      setError("We couldn't identify your device. Reconnect to the myWorldConnect Wi-Fi network and reopen the hotspot page.");
      return;
    }
    setBusy(true);
    try {
      const d = await post<PurchaseStart>("/api/hotspot/purchase", {
        planCode: planSel,
        ...(params ?? {}),
        ...(promoInput.trim() ? { promoCode: promoInput.trim() } : {}),
      });
      setPurchase({ reference: d.reference, token: d.token, label: d.plan.name });
      savePendingPurchase({ reference: d.reference, token: d.token, label: d.plan.name });
      setPayPhase(
        d.providerMode === "SIMULATED"
          ? "Demo provider — waiting for the lab settlement…"
          : "Payment opened — complete it in the provider window…",
      );
      if (d.checkoutUrl) {
        window.location.href = d.checkoutUrl; // hosted checkout — return leg carries pay/ptok
      }
    } catch (err) {
      setPromoInput(""); // a rejected code must not silently ride the next attempt
      setError(customerError(err, "We couldn't start your payment. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  // ---- portal self-registration: account + device link in one request ----
  const registerSelf = async () => {
    setError(null);
    setBusy(true);
    try {
      const d = await post<RegisterResult>("/api/hotspot/register", {
        name: regName.trim(),
        email: regEmail.trim(),
        password: regPassword,
        phone: regPhone.trim() || undefined,
        ...(params ?? {}),
        // Registration remains available without a MAC, but never bind an
        // invalid/multicast MAC as the new account's device identity.
        mac: deviceMac,
      });
      setRegResult(d);
    } catch (err) {
      setError(customerError(err, "We couldn't create your account. Check your details and try again."));
    } finally {
      setBusy(false);
    }
  };

  const stopPolling = () => {
    if (pollTimer.current) { clearTimeout(pollTimer.current); pollTimer.current = null; }
  };

  /** Give up the watch and let the buyer pick a plan again (no server call — the
   * payment simply settles or expires on its own; the sweep releases its stock). */
  const abandonPurchase = () => {
    stopPolling();
    setPurchase(null);
    setPayPhase(null);
    savePendingPurchase(null);
  };

  // Poll every 3 s for up to ~2 min: settlement lands via the verified provider
  // webhook (or the lab settle engine); SUCCESS returns the voucher code to the
  // token holder only, and the portal immediately connects this device with it.
  // Sweep round 3: persistent poll failures now surface after 5 consecutive
  // errors with a manual "check again" affordance instead of being swallowed
  // forever, and terminal outcomes clear the mirrored sessionStorage entry.
  useEffect(() => {
    if (!purchase) return;
    stopPolling();
    pollTries.current = 0;
    pollErrors.current = 0;
    const tick = async () => {
      pollTries.current += 1;
      if (pollTries.current > 40) {
        setPayPhase("Still waiting for the payment confirmation — check again below or start over.");
        return;
      }
      try {
        const d = await api<PurchasePoll>(`/api/hotspot/purchase/status?ref=${purchase.reference}&token=${purchase.token}`);
        pollErrors.current = 0;
        if (d.status === "SUCCESSFUL" && d.code) {
          stopPolling();
          savePendingPurchase(null);
          setPayPhase("Payment received — connecting you…");
          void connect(d.code); // reuse the ordinary redeem/connect rail (RADIUS)
          return;
        }
        if (d.status === "REFUND_PENDING") {
          stopPolling();
          setPayPhase(customerError(d.message, "We're reviewing this payment. Your voucher will be available once the review is complete."));
          return;
        }
        if (d.status === "REFUNDED") {
          stopPolling();
          setPurchase(null);
          setPayPhase(null);
          savePendingPurchase(null);
          setError(customerError(d.message, "This payment was refunded, so no voucher was issued. Contact support if you need help."));
          return;
        }
        if (d.status === "FAILED" || d.status === "EXPIRED" || d.status === "REVERSED") {
          stopPolling();
          setPurchase(null);
          setPayPhase(null);
          savePendingPurchase(null);
          setError(customerError(d.failureReason, "Your payment didn't go through, and no voucher was issued. Please try again or choose another payment method."));
          return;
        }
      } catch {
        // transient poll errors (rate limit, network) — keep waiting, but not forever
        pollErrors.current += 1;
        if (pollErrors.current >= 5) {
          setPayPhase("Connection to the payment service is flaky — use “Check payment again” below.");
          return;
        }
      }
      pollTimer.current = setTimeout(() => void tick(), 3000);
    };
    void tick();
    return stopPolling;
  }, [purchase?.reference, pollNonce]);

  return (
    <div className="relative min-h-screen overflow-hidden bg-gradient-to-br from-sky-100 via-white to-cyan-50 flex flex-col items-center px-4 py-8">
      {/* decorative background — pure presentational, never interactive */}
      <div aria-hidden className="pointer-events-none absolute -left-24 -top-24 h-72 w-72 rounded-full bg-sky-300/20 blur-3xl" />
      <div aria-hidden className="pointer-events-none absolute -bottom-28 -right-20 h-80 w-80 rounded-full bg-cyan-300/25 blur-3xl" />
      <div className="relative z-10 w-full max-w-md space-y-4">

        {/* brand hero */}
        <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-sky-600 via-sky-500 to-cyan-500 p-5 text-white shadow-xl shadow-sky-200/70">
          <Wifi aria-hidden className="absolute -right-6 -top-6 h-32 w-32 text-white/10" />
          <div className="relative flex items-center gap-3">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-white/15 backdrop-blur">
              <Wifi className="h-6 w-6" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl font-bold tracking-tight">MyWorldConnect</h1>
              <p className="mt-0.5 text-xs font-medium tracking-wide text-emerald-100/80">Connect. Access. Thrive.</p>
              <p className="text-xs text-sky-100">Fast, secure internet — connect in seconds</p>
            </div>
          </div>
          <div className="relative mt-4 flex flex-wrap gap-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-medium backdrop-blur">
              <Gauge className="h-3 w-3" /> Up to 50 Mbps
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-medium backdrop-blur">
              <ShieldCheck className="h-3 w-3" /> RADIUS-secured
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-medium backdrop-blur">
              <Store className="h-3 w-3" /> Agent support
            </span>
          </div>
        </div>

        {/* device session, current subscription, balance and history */}
        {deviceMacAvailable && (status.loading && !status.data ? (
          <Card><CardContent className="flex items-center gap-2 py-3 text-sm text-muted-foreground"><Spinner label="Checking this device…" /></CardContent></Card>
        ) : status.data ? (
          <Card>
            <CardContent className="space-y-4 p-4">
              <div className="flex items-start gap-3">
                {status.data.online
                  ? <CircleCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                  : <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />}
                <div className="min-w-0 text-sm">
                  <p className={status.data.online ? "font-medium text-emerald-800" : "font-medium text-amber-800"}>
                    {status.data.pendingAccounting
                      ? "Connection detected — waiting for NAS accounting"
                      : status.data.online
                        ? "This device is online"
                        : status.data.authenticated
                          ? "Subscription available — device offline"
                          : "This device is not connected yet"}
                  </p>
                  {displayMac(params?.mac) ? (
                    <p className="mt-1 font-mono text-xs text-slate-600">
                      Device MAC: {displayMac(params?.mac)}
                    </p>
                  ) : params?.ip ? (
                    <p className="mt-1 font-mono text-xs text-slate-600">
                      Device IP: {params.ip}
                    </p>
                  ) : null}
                  {params?.nas && (!params.chapIdHex || !params.chapChallengeHex) ? (
                    <p className="mt-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800">
                      RouterOS challenge not received. Reconnect through the Wi-Fi login page: <b>10.32.0.1/login</b>. The external login page must redirect back with CHAP details.
                    </p>
                  ) : null}
                  <p className="text-muted-foreground">
                    {status.data.pendingAccounting
                      ? "Your voucher was accepted. The private plan and balance will appear as soon as the NAS sends its first accounting record."
                      : status.data.authenticated
                        ? "Your device-bound account view is active. Subscription and usage figures update from network accounting."
                        : status.data.online
                          ? "Your session is active. Recover access on this device to view its private plan and usage."
                          : "Enter a voucher code below to connect, or recover access to an existing subscription."}
                  </p>
                </div>
                {status.loading ? <Spinner label="Refreshing…" /> : null}
              </div>
              {status.data.authenticated && status.data.subscription ? (
                <div className="space-y-3 border-t pt-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="text-xs text-muted-foreground">Current subscription</p>
                      <p className="font-semibold text-slate-900">{status.data.subscription.product}</p>
                      <p className="text-[11px] text-muted-foreground">{status.data.subscription.productCode} · {status.data.subscription.reference}</p>
                    </div>
                    <Badge variant="outline" className="border-emerald-200 text-emerald-700">{status.data.subscription.status}</Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-2 rounded-lg border bg-slate-50 p-3 text-xs sm:grid-cols-4">
                    <div>
                      <p className="text-muted-foreground">Active data balance</p>
                      <p className="text-base font-semibold text-emerald-700">{status.data.subscription.remainingMb === null ? "Unlimited" : `${(status.data.subscription.remainingMb / 1024).toFixed(2)} GB`}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Bundle allowance</p>
                      <p className="font-semibold">{status.data.subscription.allowanceMb === null ? "Unlimited" : `${(status.data.subscription.allowanceMb / 1024).toFixed(2)} GB`}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Total used</p>
                      <p className="font-semibold">{(status.data.subscription.usedMb / 1024).toFixed(2)} GB</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Expires</p>
                      <p className="font-semibold">{status.data.subscription.expiryTime ? fmtWhen(status.data.subscription.expiryTime) : "No fixed expiry"}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Download used</p>
                      <p className="font-semibold">{(status.data.subscription.downloadUsedMb / 1024).toFixed(2)} GB</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Upload used</p>
                      <p className="font-semibold">{(status.data.subscription.uploadUsedMb / 1024).toFixed(2)} GB</p>
                    </div>
                    {status.data.subscription.promoDataMb > 0 ? (
                      <div>
                        <p className="text-muted-foreground">Promo balance</p>
                        <p className="font-semibold">{(Math.max(0, status.data.subscription.promoDataMb - status.data.subscription.promoDataUsedMb) / 1024).toFixed(2)} GB</p>
                      </div>
                    ) : null}
                    {status.data.subscription.rolloverMb > 0 ? (
                      <div>
                        <p className="text-muted-foreground">Rollover balance</p>
                        <p className="font-semibold">{(Math.max(0, status.data.subscription.rolloverMb - status.data.subscription.rolloverUsedMb) / 1024).toFixed(2)} GB</p>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : status.data.authenticated ? (
                <p className="border-t pt-3 text-sm text-muted-foreground">No active subscription is attached to this device. Your previous usage history may still be available below.</p>
              ) : null}
              {status.data.authenticated ? (
                <div className="border-t pt-3">
                  <Button size="sm" variant="outline" onClick={() => {
                    const next = !historyOpen;
                    setHistoryOpen(next);
                    if (next && !status.data?.dailyUsage) void loadUsageHistory();
                  }}>
                    <History className="mr-1.5 h-4 w-4" /> {historyOpen ? "Hide usage history" : "Usage history (last 14 days)"}
                  </Button>
                  {historyOpen ? (
                    <div className="mt-3 space-y-2">
                      {historyLoading ? <Spinner label="Loading usage history…" /> : null}
                      {historyError ? (
                        <div className="space-y-2 text-sm text-red-700">
                          <p>Usage history could not be loaded. Check your connection and retry.</p>
                          <Button size="sm" variant="outline" onClick={() => void loadUsageHistory()}>Retry history</Button>
                        </div>
                      ) : null}
                      {status.data.dailyUsage ? (
                        <>
                          <div className="overflow-x-auto rounded-lg border">
                            <table className="w-full text-left text-xs">
                              <thead className="bg-slate-50 text-muted-foreground">
                                <tr><th className="px-3 py-2">Date</th><th className="px-3 py-2 text-right">Download</th><th className="px-3 py-2 text-right">Upload</th><th className="px-3 py-2 text-right">Total</th></tr>
                              </thead>
                              <tbody>
                                {status.data.dailyUsage.days.slice().reverse().map((day) => (
                                  <tr key={day.day} className="border-t">
                                    <td className="px-3 py-2">{new Date(`${day.day}T12:00:00+01:00`).toLocaleDateString("en-NG")}</td>
                                    <td className="px-3 py-2 text-right">{(day.downMb / 1024).toFixed(2)} GB</td>
                                    <td className="px-3 py-2 text-right">{(day.upMb / 1024).toFixed(2)} GB</td>
                                    <td className="px-3 py-2 text-right font-medium">{((day.downMb + day.upMb) / 1024).toFixed(2)} GB</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {status.data.dailyUsage.truncated ? <p className="text-[11px] text-amber-700">Recent activity may be under-counted because the history query reached its safety limit.</p> : null}
                          <p className="text-[11px] text-muted-foreground">{status.data.dailyUsage.derivedNote}</p>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          </Card>
        ) : null)}

        {/* sponsored slider (all tabs) — renders only when servable creatives exist */}
        {deviceMacAvailable ? <CaptiveAdSlider /> : null}

        {/* Voucher and purchase UI requires a NAS-supplied device MAC. */}
        <Card>
          <CardContent className="space-y-4 pt-6">
            {!deviceMacAvailable ? (
              <p role="status" className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                We couldn&apos;t identify your device. Reconnect to the myWorldConnect Wi-Fi network and reopen this page to load vouchers or buy a plan. You can still register here or log in through the customer portal.
              </p>
            ) : null}
            <div className={deviceMacAvailable ? "grid grid-cols-3 gap-2" : "grid grid-cols-1 gap-2"}>
              {deviceMacAvailable ? <Button
                variant={activeMode === "code" ? "default" : "outline"}
                size="sm"
                className={activeMode === "code" ? "h-11 bg-sky-600 hover:bg-sky-700" : "h-11"}
                onClick={() => setMode("code")}
              >
                <Ticket className="h-4 w-4" /> Code
              </Button> : null}
              {deviceMacAvailable ? <Button
                variant={activeMode === "buy" ? "default" : "outline"}
                size="sm"
                className={activeMode === "buy" ? "h-11 bg-sky-600 hover:bg-sky-700" : "h-11"}
                onClick={() => setMode("buy")}
              >
                <CreditCard className="h-4 w-4" /> Buy
              </Button> : null}
              <Button
                variant={activeMode === "account" ? "default" : "outline"}
                size="sm"
                className={activeMode === "account" ? "h-11 bg-sky-600 hover:bg-sky-700" : "h-11"}
                onClick={() => setMode("account")}
              >
                <UserPlus className="h-4 w-4" /> Account
              </Button>
            </div>

            {activeMode === "code" ? (
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="vcode" className="flex items-center gap-2"><Ticket className="h-4 w-4 text-sky-700" /> Enter your voucher code</Label>
                  <Input
                    id="vcode"
                    value={code}
                    onChange={(e) => {
                      const input = e.currentTarget;
                      const next = formatVoucherCodeInputWithCaret(input.value, input.selectionStart);
                      setCode(next.value);
                      requestAnimationFrame(() => {
                        if (input.isConnected) input.setSelectionRange(next.caret, next.caret);
                      });
                    }}
                    onKeyDown={(e) => { if (e.key === "Enter" && !busy) void connect(); }}
                    placeholder="HFXV-0000-0000-0000"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    className="h-11 font-mono tracking-wider"
                    disabled={busy}
                  />
                </div>
                <ErrorNote message={error} />
                <Button className="h-11 w-full bg-sky-600 hover:bg-sky-700" onClick={() => void connect()} disabled={busy || !code.trim()}>
                  {busy ? "Connecting…" : "Connect"}
                </Button>
                <p className="text-xs text-muted-foreground flex items-start gap-2">
                  <Store className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  Codes are sold at every MyWorldConnect agent shop — they are printed on your receipt and work on this page.
                </p>
                <p className="text-xs text-muted-foreground">
                  Lost your voucher?{" "}
                  <a
                    href={`/hotspot/recover?${new URLSearchParams({
                      mac: params?.mac ?? "", ip: params?.ip ?? "", nas: params?.nas ?? "",
                      dst: params?.dst ?? "", chapIdHex: params?.chapIdHex ?? "",
                      chapChallengeHex: params?.chapChallengeHex ?? "",
                    }).toString()}`}
                    className={portalLinkClass}
                  >Recover access securely</a>
                </p>
                <div className="space-y-2 rounded-lg border border-sky-200 bg-sky-50/60 p-3">
                  <Label htmlFor="device-rebind-claim" className="text-sm font-medium">Have a device recovery code from support?</Label>
                  <p className="text-xs text-muted-foreground">Connect to this MyWorldConnect Wi-Fi first, then enter the one-time code provided by an authorised support officer.</p>
                  <div className="flex gap-2">
                    <Input id="device-rebind-claim" value={rebindClaimCode} onChange={(e) => setRebindClaimCode(e.target.value)}
                      placeholder="Paste one-time recovery code" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                      className="min-w-0 font-mono" disabled={rebindClaimBusy} />
                    <Button type="button" variant="outline" onClick={() => void redeemDeviceRebindClaim()}
                      disabled={rebindClaimBusy || rebindClaimCode.trim().length < 30}>
                      {rebindClaimBusy ? "Verifying…" : "Recover"}
                    </Button>
                  </div>
                  {rebindClaimMessage ? <p role="status" className="text-xs text-emerald-700">{rebindClaimMessage}</p> : null}
                  {rebindClaimError ? <p role="alert" className="text-xs text-red-600">{rebindClaimError}</p> : null}
                </div>
                <p className="text-xs text-muted-foreground flex items-start gap-2">
                  <LogIn className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    Already have a MyWorldConnect account?{" "}
                    <a href="/portal" className={portalLinkClass}>Sign in at the customer portal</a>{" "}
                    to manage your subscription, wallet and support — this page stays the way to get this device online.
                  </span>
                </p>
              </div>
            ) : activeMode === "buy" ? (
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="plansearch" className="flex items-center gap-2"><CreditCard className="h-4 w-4 text-sky-700" /> Pick a plan and pay online</Label>
                  {/* Tri-state (sweep round 3): the initial load used to render the
                      "unavailable" copy while the board was still loading. */}
                  {plans.loading ? (
                    <div className="py-3 flex justify-center"><Spinner label="Loading plans…" /></div>
                  ) : plans.error ? (
                    <div className="space-y-2">
                      <ErrorNote message={`Could not load the plan board: ${plans.error}`} />
                      <Button size="sm" variant="outline" onClick={() => void loadPlans()}><RefreshCcw className="h-3.5 w-3.5" /> Retry</Button>
                    </div>
                  ) : plans.data && plans.data.length > 0 ? (
                    /* Searchable plan picker (was a raw <select> dropdown): type to
                       filter by name / speed / data / price, tap a row to select.
                       The native dropdown could not be searched and hid the
                       speed/data details the board shows. */
                    <div className="space-y-2">
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          id="plansearch"
                          value={buyQuery}
                          onChange={(e) => setBuyQuery(e.target.value)}
                          placeholder="Search plans — name, speed, data, price…"
                          className="h-11 pl-9"
                          autoCorrect="off"
                          spellCheck={false}
                          disabled={busy || !!purchase}
                        />
                      </div>
                      <div
                        role="radiogroup"
                        aria-label="Plans"
                        className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border bg-background p-1.5"
                      >
                        {buyPlans.length === 0 ? (
                          <p className="px-2 py-3 text-sm text-muted-foreground">
                            No plan matches “{buyQuery.trim()}” — clear the search to see all {plans.data.length} plan{plans.data.length === 1 ? "" : "s"}.
                          </p>
                        ) : (
                          buyPlans.map((p) => {
                            const selected = planSel === p.code;
                            return (
                              <button
                                key={p.code}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                disabled={busy || !!purchase}
                                onClick={() => setPlanSel(p.code)}
                                className={`w-full rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-60 ${
                                  selected
                                    ? "border-sky-600 bg-sky-50 ring-1 ring-sky-600"
                                    : "border-border bg-white hover:bg-sky-50/60"
                                }`}
                              >
                                <span className="flex items-center justify-between gap-2">
                                  <span className="min-w-0 truncate text-sm font-medium">
                                    {p.name}
                                    {p.isSocial ? (
                                      <span className="ml-1.5 inline-block rounded bg-purple-100 px-1 py-0.5 align-middle text-[9px] font-semibold uppercase tracking-wide text-purple-700">Social</span>
                                    ) : null}
                                    {p.promo ? (
                                      <span className="ml-1.5 inline-block rounded bg-emerald-100 px-1 py-0.5 align-middle text-[9px] font-semibold uppercase tracking-wide text-emerald-700">{p.promo.discountLabel}</span>
                                    ) : null}
                                  </span>
                                  <Badge className={`shrink-0 ${selected ? "bg-sky-600 hover:bg-sky-700" : p.promo ? "bg-emerald-600 hover:bg-emerald-700" : "bg-slate-600 hover:bg-slate-700"}`}>
                                    {naira(p.promo ? p.promo.priceNaira : p.priceNaira)}
                                  </Badge>
                                </span>
                                <span className="block text-xs text-muted-foreground">
                                  {p.speedDownMbps ? `${p.speedDownMbps} Mbps ↓` : null}
                                  {p.speedUpMbps ? ` · ${p.speedUpMbps} Mbps ↑` : null}
                                  {p.dataGb ? ` · ${p.dataGb} GB` : " · no fixed cap"}
                                  {` · ${p.validityLabel}`}
                                </span>
                                {p.promo ? (
                                  <span className="mt-1 block text-[11px] font-medium text-emerald-700">
                                    {p.promo.name}: <s className="text-slate-400">{naira(p.promo.originalPriceNaira)}</s> {naira(p.promo.priceNaira)} at checkout
                                  </span>
                                ) : null}
                                {p.isSocial && p.apps?.length ? (
                                  <span className="mt-1 block text-[11px] font-medium text-purple-700">
                                    Only {p.apps.join(", ")} get internet on this bundle
                                  </span>
                                ) : null}
                              </button>
                            );
                          })
                        )}
                      </div>
                      {selectedPlan ? (
                        <p className="text-xs text-muted-foreground">
                          Selected: <b>{selectedPlan.name}</b> — {naira(selectedPlan.promo ? selectedPlan.promo.priceNaira : selectedPlan.priceNaira)} · {selectedPlan.validityLabel}.
                          {selectedPlan.promo
                            ? ` ${selectedPlan.promo.discountLabel} applied automatically (${selectedPlan.promo.code}).`
                            : ""}
                          {selectedPlan.isSocial && selectedPlan.apps?.length
                            ? ` App-scoped bundle: only ${selectedPlan.apps.join(", ")} get internet.` : ""}
                          {" "}Payment opens on the provider&apos;s secure checkout.
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">Tap a plan above to select it, then pay online below.</p>
                      )}
                      {/* Optional walk-in promo code — the board already shows the
                          auto-applied price; a code covers flyer/agent campaigns. */}
                      <div className="relative">
                        <Ticket className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          id="promocode"
                          value={promoInput}
                          onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
                          placeholder="Promo code (optional)"
                          className="h-10 pl-9"
                          autoCorrect="off"
                          spellCheck={false}
                          disabled={busy || !!purchase}
                          maxLength={40}
                        />
                      </div>
                      {promoInput.trim() ? (
                        <p className="text-[11px] text-muted-foreground">
                          Code <b>{promoInput.trim()}</b> is checked when you pay — an invalid or expired code stops the checkout, so you can clear it to continue at the normal price.
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">Plan board unavailable right now — try the code tab or an agent shop.</p>
                  )}
                </div>
                <ErrorNote message={error} />
                {purchase ? (
                  <div className="space-y-2 rounded-lg border bg-sky-50/60 p-3 text-sm">
                    <p className="flex items-center gap-2 font-medium text-sky-900">
                      <Hourglass className="h-4 w-4 animate-pulse" /> {payPhase ?? "Waiting for payment confirmation…"}
                    </p>
                    <p className="text-xs text-muted-foreground">{purchase.label} · reference {purchase.reference} · keep this page open</p>
                    <p className="text-[11px] text-muted-foreground">
                      In this demo the operator confirms lab payments from the admin console — or use the buttons below.
                    </p>
                    <div className="flex gap-2 pt-1">
                      <Button size="sm" variant="outline" className="flex-1" onClick={() => setPollNonce((n) => n + 1)}>
                        <RefreshCcw className="h-3.5 w-3.5" /> Check payment again
                      </Button>
                      <Button size="sm" variant="ghost" className="flex-1 text-muted-foreground" onClick={abandonPurchase}>
                        <XCircle className="h-3.5 w-3.5" /> Start over
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button className="h-11 w-full bg-sky-600 hover:bg-sky-700" onClick={() => void startPurchase()} disabled={busy || !planSel}>
                    {busy ? "Opening checkout…" : "Buy & pay securely"}
                  </Button>
                )}
                <p className="text-xs text-muted-foreground flex items-start gap-2">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  Payment runs on the provider&apos;s secure checkout page — the portal never sees your card details. When it succeeds, this device connects automatically.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {regResult ? (
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <CircleCheck className="h-8 w-8 shrink-0 text-emerald-600" />
                      <div>
                        <p className="font-semibold text-emerald-800">Account created</p>
                        <p className="text-xs text-muted-foreground">Account {regResult.accountNumber} — keep your password safe.</p>
                      </div>
                    </div>
                    <div className="space-y-1.5 rounded-lg border bg-white p-3 text-sm">
                      {regResult.linked && regResult.device ? (
                        <p className="flex items-start gap-2">
                          <Wifi className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-700" />
                          <span>This device ({regResult.device}) is linked to your account — every code you enter here and every plan you buy on this page now belongs to your account history.</span>
                        </p>
                      ) : (
                        <p className="text-muted-foreground">
                          Sign in at the{" "}
                          <a href="/portal" className={portalLinkClass}>customer portal</a>{" "}
                          from any browser to manage your account. Device linking works automatically when you open this page through the hotspot router.
                        </p>
                      )}
                      {regResult.verificationRequired ? (
                        <p className="text-xs text-muted-foreground flex items-start gap-2">
                          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            {otpDestination(regResult.delivery)
                              ? `We sent a verification code to ${otpDestination(regResult.delivery)} — enter it in the app or portal to verify your contact.`
                              : "Your verification code could not be delivered automatically right now — request a fresh one from the app or portal (resend) and try again."}
                            {regResult.devVerificationCode ? ` (Dev code: ${regResult.devVerificationCode})` : ""}
                          </span>
                        </p>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Already registered?{" "}
                      <a href="/portal" className={portalLinkClass}>Sign in at the customer portal</a>{" "}
                      — no need to create another account.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="space-y-2">
                      <Label htmlFor="regname" className="flex items-center gap-2"><UserPlus className="h-4 w-4 text-sky-700" /> Create your MyWorldConnect account</Label>
                      <Input
                        id="regname"
                        value={regName}
                        onChange={(e) => setRegName(e.target.value)}
                        placeholder="Your full name"
                        autoCapitalize="words"
                        className="h-11"
                        disabled={busy}
                      />
                    </div>
                    <div className="space-y-2">
                      <Input
                        id="regemail"
                        type="email"
                        value={regEmail}
                        onChange={(e) => setRegEmail(e.target.value)}
                        placeholder="Email address"
                        autoCorrect="off"
                        spellCheck={false}
                        className="h-11"
                        disabled={busy}
                      />
                    </div>
                    <div className="space-y-2">
                      <Input
                        id="regphone"
                        type="tel"
                        value={regPhone}
                        onChange={(e) => setRegPhone(e.target.value)}
                        placeholder="Phone (optional)"
                        className="h-11"
                        disabled={busy}
                      />
                    </div>
                    <div className="space-y-2">
                      <PasswordInput
                        id="regpass"
                        value={regPassword}
                        onChange={(e) => setRegPassword(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter" && !busy) void registerSelf(); }}
                        placeholder="Password (at least 8 characters)"
                        autoCorrect="off"
                        className="h-11"
                        disabled={busy}
                      />
                    </div>
                    <ErrorNote message={error} />
                    <Button
                      className="h-11 w-full bg-sky-600 hover:bg-sky-700"
                      onClick={() => void registerSelf()}
                      disabled={busy || !regName.trim() || !regEmail.trim() || regPassword.length < 8}
                    >
                      {busy ? "Creating account…" : "Create my account"}
                    </Button>
                    <p className="text-xs text-muted-foreground flex items-start gap-2">
                      <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        This device links to your account automatically — your voucher codes, purchases and usage land under your name instead of the anonymous walk-in record.{" "}
                        <a href="/portal" className={portalLinkClass}>Sign in at the customer portal</a>.
                      </span>
                    </p>
                  </>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* success receipt */}
        {deviceMacAvailable && receipt ? (
          <div ref={receiptRef}>
            <Card className={receipt.reconnected ? "border-emerald-200 bg-emerald-50/60" : "border-emerald-200"}>
              <CardContent className="space-y-3 pt-6">
                <div className="flex items-center gap-3">
                  <CircleCheck className="h-8 w-8 shrink-0 text-emerald-600" />
                  <div>
                    <p className="font-semibold text-emerald-800">{receipt.redirect.adapter === "MIKROTIK" ? "Voucher accepted — completing router login" : receipt.reconnected ? "Welcome back — you're connected" : "You're connected"}</p>
                    <p className="text-xs text-muted-foreground">{receipt.redirect.adapter === "MIKROTIK" ? "Your device will be shown as connected only after the router confirms the session." : receipt.message}</p>
                  </div>
                </div>
                {receipt.plan ? (
                  <div className="space-y-2 rounded-lg border bg-white p-3 text-sm">
                    <div className="flex items-center justify-between">
                      <span className="font-medium">{receipt.plan.product}</span>
                      <Badge variant="outline" className="border-emerald-200 text-emerald-700">{receipt.plan.validityLabel}</Badge>
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span className="flex items-center gap-1"><Gauge className="h-3.5 w-3.5" /> {receipt.plan.speedDownMbps ?? "?"} Mbps ↓ / {receipt.plan.speedUpMbps ?? "?"} Mbps ↑</span>
                      <span className="flex items-center gap-1"><Database className="h-3.5 w-3.5" /> {receipt.plan.dataGb ? `${receipt.plan.dataGb} GB data` : "No fixed cap*"}</span>
                      <span className="flex items-center gap-1 col-span-2"><Clock className="h-3.5 w-3.5" /> Access until {fmtWhen(receipt.plan.expiresAt)}</span>
                    </div>
                    <p className="text-[10px] text-muted-foreground">*Subject to fair-usage policy where the plan carries one.</p>
                  </div>
                ) : null}
                <div className="rounded-lg border bg-white p-3 text-sm space-y-1">
                  <p className="text-xs text-muted-foreground">Your code (keep it — you re-enter it to log back in):</p>
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-mono text-base font-semibold tracking-wider break-all">{receipt.code}</p>
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(receipt.code);
                          setCopied(true);
                          setTimeout(() => setCopied(false), 2000);
                        } catch {
                          /* clipboard blocked (older browser / permissions) — the code stays visible above */
                        }
                      }}
                    >
                      {copied ? <><Check className="h-3.5 w-3.5" /> Copied</> : <><Copy className="h-3.5 w-3.5" /> Copy</>}
                    </Button>
                  </div>
                  {receipt.subscriptionReference ? <p className="text-[10px] text-muted-foreground">Activation ref {receipt.subscriptionReference}</p> : null}
                </div>
                {receipt.portalAccessAvailable === false ? (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                    Your voucher activation is preserved, but this device's private usage view could not be enabled. Internet login can still proceed; ask the network operator to verify the hotspot credential-encryption configuration.
                  </p>
                ) : null}
                {browsingTarget ? (
                  <>
                    <Button className="w-full bg-emerald-600 hover:bg-emerald-700" onClick={() => { window.location.href = browsingTarget; }}>
                      Start browsing <ArrowRight className="ml-1 h-4 w-4" />
                    </Button>
                    <p className="text-center text-xs text-muted-foreground">Handing you over to the network automatically…</p>
                  </>
                ) : null}
              </CardContent>
            </Card>
          </div>
        ) : null}

        {/* walk-in promos banner — server-projected active promotions */}
        {deviceMacAvailable && plans.promos.length > 0 ? (
          <Card className="border-emerald-200 bg-emerald-50/60">
            <CardContent className="space-y-2 pt-6">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-emerald-800">
                <Ticket className="h-4 w-4" /> Walk-in promos running now
              </h2>
              <ul className="space-y-1.5">
                {plans.promos.map((pr) => (
                  <li key={pr.code} className="text-xs text-emerald-900">
                    <b>{pr.name}</b>
                    {pr.discountLabel ? <> — {pr.discountLabel}</> : null}
                    {pr.bonusGb ? <> — +{pr.bonusGb} GB bonus data</> : null}
                    {pr.planCodes.length ? <span className="text-emerald-700"> (selected plans)</span> : null}
                    {pr.description ? <span className="block text-[11px] text-emerald-700">{pr.description}</span> : null}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ) : null}

        {/* plan board — what codes are sold for */}
        {deviceMacAvailable ? <Card>
          <CardContent className="space-y-3 pt-6">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Plans you can buy as codes</h2>
              {!plans.loading && !plans.error && plans.data && plans.data.length > 0 ? (
                <Badge variant="outline" className="text-muted-foreground">
                  {boardQuery.trim() ? `${boardPlans.length} of ${plans.data.length}` : plans.data.length}
                </Badge>
              ) : null}
            </div>
            {plans.loading ? (
              <div className="py-4 flex justify-center"><Spinner label="Loading plans…" /></div>
            ) : plans.error ? (
              <div className="space-y-2">
                <ErrorNote message={`Could not load the plan board: ${plans.error}`} />
                <Button size="sm" variant="outline" onClick={() => void loadPlans()}><RefreshCcw className="h-3.5 w-3.5" /> Retry</Button>
              </div>
            ) : !plans.data || plans.data.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">
                No plans are currently sold as codes — ask a MyWorldConnect agent about availability.
              </p>
            ) : (
              <div className="space-y-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    aria-label="Search plans you can buy as codes"
                    value={boardQuery}
                    onChange={(e) => setBoardQuery(e.target.value)}
                    placeholder="Search plans — name, speed, data, price…"
                    className="h-10 pl-9"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
                {boardPlans.length === 0 ? (
                  <p className="py-2 text-sm text-muted-foreground">
                    No plan matches “{boardQuery.trim()}” — clear the search to see all {plans.data.length} plan{plans.data.length === 1 ? "" : "s"}.
                  </p>
                ) : (
                  boardPlans.map((p) => (
                    <div key={p.code} className="flex items-start justify-between gap-3 rounded-lg border p-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">
                          {p.name}
                          {p.isSocial ? (
                            <span className="ml-1.5 inline-block rounded bg-purple-100 px-1 py-0.5 align-middle text-[9px] font-semibold uppercase tracking-wide text-purple-700">Social</span>
                          ) : null}
                          {p.promo ? (
                            <span className="ml-1.5 inline-block rounded bg-emerald-100 px-1 py-0.5 align-middle text-[9px] font-semibold uppercase tracking-wide text-emerald-700">{p.promo.discountLabel}</span>
                          ) : null}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {p.speedDownMbps ? `${p.speedDownMbps} Mbps ↓` : null}
                          {p.speedUpMbps ? ` · ${p.speedUpMbps} Mbps ↑` : null}
                          {p.dataGb ? ` · ${p.dataGb} GB` : " · no fixed cap"}
                          {` · ${p.validityLabel}`}
                        </p>
                        {p.promo ? (
                          <p className="mt-1 text-[11px] font-medium text-emerald-700">
                            {p.promo.name}: <s className="text-slate-400">{naira(p.promo.originalPriceNaira)}</s> {naira(p.promo.priceNaira)} online
                          </p>
                        ) : null}
                        {p.isSocial && p.apps?.length ? (
                          <p className="mt-1 text-[11px] font-medium text-purple-700">Only {p.apps.join(", ")} work on this bundle</p>
                        ) : null}
                      </div>
                      <Badge className={`shrink-0 ${p.promo ? "bg-emerald-600 hover:bg-emerald-700" : "bg-sky-600 hover:bg-sky-700"}`}>{naira(p.promo ? p.promo.priceNaira : p.priceNaira)}</Badge>
                    </div>
                  ))
                )}
              </div>
            )}
          </CardContent>
        </Card> : null}

        {/* footer */}
        <div className="space-y-2 pb-4 pt-2 text-center">
          <div className="flex items-center justify-center gap-4 text-[11px] font-medium text-slate-500">
            <span className="inline-flex items-center gap-1"><ShieldCheck className="h-3.5 w-3.5 text-emerald-600" /> RADIUS-secured access</span>
            <span className="inline-flex items-center gap-1"><Store className="h-3.5 w-3.5 text-sky-600" /> Agent shops nationwide</span>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Access is authorised over RADIUS for the exact validity of your plan. Need help? Visit the agent shop where you bought your code.
          </p>
        </div>
      </div>
    </div>
  );
}
