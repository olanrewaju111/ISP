"use client";

import { useEffect, useState } from "react";

type ApiEnvelope<T> = { ok: boolean; data?: T; error?: { message?: string } };

function readContext() {
  const q = new URLSearchParams(window.location.search);
  return {
    mac: q.get("mac") ?? "",
    ip: q.get("ip") ?? "",
    nas: q.get("nas") ?? "",
    dst: q.get("dst") ?? "",
    chapIdHex: q.get("chapIdHex") ?? "",
    chapChallengeHex: q.get("chapChallengeHex") ?? "",
  };
}

export default function HotspotRecoveryView() {
  const [context, setContext] = useState<ReturnType<typeof readContext> | null>(null);
  const [email, setEmail] = useState("");
  const [reference, setReference] = useState("");
  const [code, setCode] = useState("");
  const [requested, setRequested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [devCode, setDevCode] = useState("");

  useEffect(() => setContext(readContext()), []);

  async function requestCode() {
    setBusy(true); setMessage(""); setDevCode("");
    try {
      const response = await fetch("/api/hotspot/recovery/request", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, subscriptionReference: reference }),
        cache: "no-store",
      });
      const body = await response.json() as ApiEnvelope<{ message: string; devVerificationCode?: string }>;
      if (!response.ok || !body.ok) throw new Error(body.error?.message ?? "Could not request a recovery code.");
      setRequested(true);
      setDevCode(body.data?.devVerificationCode ?? "");
      setMessage(body.data?.message ?? "If the account and subscription match, a verification code has been sent to its verified contact.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not request a recovery code.");
    } finally { setBusy(false); }
  }

  async function verifyAndReconnect() {
    if (!context) return;
    setBusy(true); setMessage("");
    try {
      const verifyResponse = await fetch("/api/hotspot/recovery/verify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, subscriptionReference: reference, code, mac: context.mac, nas: context.nas, ip: context.ip }),
        cache: "no-store",
      });
      const verified = await verifyResponse.json() as ApiEnvelope<{ recovered: boolean; username: string }>;
      if (!verifyResponse.ok || !verified.ok) throw new Error(verified.error?.message ?? "Verification failed. Request a new code.");
      if (!context.chapIdHex || !context.chapChallengeHex || !context.mac || !context.nas) {
        setMessage("Access recovery succeeded on this device. Return to the hotspot login page to complete the router challenge.");
        return;
      }

      const handbackResponse = await fetch("/api/hotspot/mikrotik/reconnect", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mac: context.mac, nas: context.nas, dst: context.dst,
          chapIdHex: context.chapIdHex, chapChallengeHex: context.chapChallengeHex,
        }),
        cache: "no-store",
      });
      const handback = await handbackResponse.json() as ApiEnvelope<{ actionUrl: string; username: string; password: string; dst: string; popup: string }>;
      if (!handbackResponse.ok || !handback.ok || !handback.data) throw new Error(handback.error?.message ?? "Recovery succeeded, but the hotspot login hand-back failed.");
      const form = document.createElement("form");
      form.method = "POST";
      form.action = handback.data.actionUrl;
      for (const [name, value] of Object.entries({
        username: handback.data.username,
        password: handback.data.password,
        dst: handback.data.dst,
        popup: handback.data.popup,
      })) {
        const field = document.createElement("input");
        field.type = "hidden"; field.name = name; field.value = value;
        form.appendChild(field);
      }
      document.body.appendChild(form);
      form.submit();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Recovery failed. Please try again.");
    } finally { setBusy(false); }
  }

  async function revokeSavedAccess() {
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/hotspot/reconnect/revoke", { method: "POST", cache: "no-store" });
      const body = await response.json() as ApiEnvelope<{ revoked: boolean; disconnectedSessions: number; disconnectPending: number }>;
      if (!response.ok || !body.ok) throw new Error(body.error?.message ?? "Could not revoke saved access.");
      setMessage(body.data?.revoked
        ? `Saved reconnect access revoked. Disconnected sessions: ${body.data.disconnectedSessions}; pending disconnects: ${body.data.disconnectPending}.`
        : "There is no valid saved reconnect credential in this browser.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not revoke saved access.");
    } finally { setBusy(false); }
  }

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10">
      <section className="mx-auto w-full max-w-md space-y-5 rounded-2xl border bg-white p-6 shadow-sm">
        <div>
          <p className="text-sm font-semibold text-sky-700">myWorldConnect</p>
          <h1 className="mt-1 text-2xl font-bold text-slate-900">Recover hotspot access</h1>
          <p className="mt-2 text-sm text-slate-600">You do not need to recover or reveal the original voucher code. We verify your registered customer contact and issue a new, revocable device credential for the active subscription.</p>
        </div>
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="recovery-email">Verified account email</label>
          <input id="recovery-email" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} className="h-11 w-full rounded-lg border px-3" />
          <label className="block pt-2 text-sm font-medium" htmlFor="recovery-reference">Subscription reference</label>
          <input id="recovery-reference" value={reference} onChange={e => setReference(e.target.value.toUpperCase())} placeholder="HFX-SUB-000001" className="h-11 w-full rounded-lg border px-3 font-mono" />
          <p className="text-xs text-slate-500">Find the reference in your customer portal. Anonymous walk-in vouchers without a verified customer account cannot be recovered this way.</p>
        </div>
        <button type="button" onClick={() => void requestCode()} disabled={busy || !email.trim() || !reference.trim()} className="h-11 w-full rounded-lg bg-sky-600 px-4 font-semibold text-white disabled:opacity-50">
          {busy ? "Please wait…" : "Send recovery code"}
        </button>
        {requested ? (
          <div className="space-y-3 border-t pt-4">
            <label className="block text-sm font-medium" htmlFor="recovery-code">Six-digit verification code</label>
            <input id="recovery-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} className="h-11 w-full rounded-lg border px-3 font-mono tracking-[0.3em]" />
            {devCode ? <p className="text-xs text-amber-700">Development test code: {devCode}</p> : null}
            <button type="button" onClick={() => void verifyAndReconnect()} disabled={busy || code.length !== 6 || !context?.mac || !context?.nas} className="h-11 w-full rounded-lg bg-slate-900 px-4 font-semibold text-white disabled:opacity-50">
              {busy ? "Verifying…" : "Verify and reconnect"}
            </button>
          </div>
        ) : null}
        {message ? <p role="status" className="rounded-lg bg-slate-100 p-3 text-sm text-slate-700">{message}</p> : null}
        <p className="text-xs text-slate-500">Recovery codes expire after 10 minutes and are single-use. Successful recovery revokes previous reconnect credentials for this subscription.</p>
        <button type="button" onClick={() => void revokeSavedAccess()} disabled={busy} className="w-full rounded-lg border border-rose-200 px-4 py-2 text-sm font-medium text-rose-700 disabled:opacity-50">
          Revoke saved reconnect access on this device
        </button>
        <a href="/portal" className="block text-center text-sm font-medium text-sky-700 underline">Open customer portal</a>
      </section>
    </main>
  );
}
