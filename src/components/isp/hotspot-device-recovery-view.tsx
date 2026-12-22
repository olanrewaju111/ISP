"use client";

import { useState } from "react";
import { Check, Copy, KeyRound, ShieldAlert } from "lucide-react";
import type { Me } from "@/app/page";

export function HotspotDeviceRecoveryView({ me }: { me: Me }) {
  const [subscriptionReference, setSubscriptionReference] = useState("");
  const [deviceMac, setDeviceMac] = useState("");
  const [reason, setReason] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [claimCode, setClaimCode] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const canIssue = me.permissions.includes("*") || me.permissions.includes("hotspot.device_rebind");

  async function issueClaim(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canIssue || busy) return;
    setBusy(true); setError(""); setClaimCode(""); setExpiresAt(""); setCopied(false);
    try {
      const response = await fetch("/api/admin/hotspot/device-rebind", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ subscriptionReference, deviceMac, reason, evidenceReference }),
      });
      const body = await response.json() as { ok?: boolean; claimCode?: string; expiresAt?: string; error?: string };
      if (!response.ok || !body.ok || !body.claimCode || !body.expiresAt) {
        throw new Error(body.error === "EVIDENCE_NOT_FOUND"
          ? "The support ticket reference was not found."
          : body.error ?? "Could not issue recovery code.");
      }
      setClaimCode(body.claimCode);
      setExpiresAt(body.expiresAt);
      setSubscriptionReference(""); setDeviceMac(""); setReason(""); setEvidenceReference("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not issue recovery code.");
    } finally { setBusy(false); }
  }

  async function copyCode() {
    try { await navigator.clipboard.writeText(claimCode); setCopied(true); }
    catch { setError("Clipboard access is unavailable. Copy the code manually."); }
  }

  if (!canIssue) {
    return <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">You are not authorised to issue hotspot device recovery codes.</p>;
  }

  return (
    <section className="mx-auto max-w-3xl space-y-6">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-700">Admin &amp; Support tools</p>
        <h1 className="mt-1 text-2xl font-semibold text-slate-950">Hotspot device recovery</h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">Issue a short-lived claim after identity verification and confirmation that the replacement device was recently observed on the registered NAS.</p>
      </header>

      <div className="flex gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0" />
        <p><strong>Controlled operation.</strong> The code is displayed once, expires in 10 minutes, and is never persisted in browser storage or logs.</p>
      </div>

      {claimCode ? (
        <div className="space-y-4 rounded-2xl border border-emerald-200 bg-white p-6 shadow-sm" aria-live="polite">
          <div className="flex items-center gap-2 text-emerald-800"><KeyRound className="h-5 w-5" /><h2 className="font-semibold">One-time customer code</h2></div>
          <p className="text-sm text-slate-600">Copy this code now and provide it through an approved support channel.</p>
          <div className="flex flex-wrap items-center gap-3">
            <output className="select-all rounded-lg border bg-slate-50 px-4 py-3 font-mono text-xl tracking-widest">{claimCode}</output>
            <button type="button" onClick={() => void copyCode()} className="inline-flex h-11 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white">
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copied ? "Copied" : "Copy code"}
            </button>
            <button type="button" onClick={() => { setClaimCode(""); setExpiresAt(""); setCopied(false); }} className="h-11 rounded-lg border px-4 text-sm font-medium">Clear code</button>
          </div>
          <p className="text-xs text-slate-500">Expires: {new Date(expiresAt).toLocaleString()}</p>
        </div>
      ) : (
        <form onSubmit={(event) => void issueClaim(event)} className="grid gap-4 rounded-2xl border bg-white p-6 shadow-sm md:grid-cols-2">
          <div className="space-y-1.5"><label htmlFor="rebind-subscription" className="text-sm font-medium">Subscription reference</label><input id="rebind-subscription" required maxLength={48} value={subscriptionReference} onChange={(event) => setSubscriptionReference(event.target.value.toUpperCase())} placeholder="HFX-SUB-000001" className="h-11 w-full rounded-lg border px-3 font-mono text-sm" /></div>
          <div className="space-y-1.5"><label htmlFor="rebind-mac" className="text-sm font-medium">Replacement device MAC</label><input id="rebind-mac" required maxLength={20} value={deviceMac} onChange={(event) => setDeviceMac(event.target.value.toUpperCase())} placeholder="AA:BB:CC:DD:EE:FF" className="h-11 w-full rounded-lg border px-3 font-mono text-sm" /></div>
          <div className="space-y-1.5 md:col-span-2"><label htmlFor="rebind-evidence" className="text-sm font-medium">Existing support ticket reference</label><input id="rebind-evidence" required maxLength={32} value={evidenceReference} onChange={(event) => setEvidenceReference(event.target.value.toUpperCase())} placeholder="TKT-0123" className="h-11 w-full rounded-lg border px-3 font-mono text-sm" /><p className="text-xs text-slate-500">The ticket must already exist. It is recorded in the audit event.</p></div>
          <div className="space-y-1.5 md:col-span-2"><label htmlFor="rebind-reason" className="text-sm font-medium">Verification and reason</label><textarea id="rebind-reason" required minLength={12} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} className="min-h-28 w-full rounded-lg border px-3 py-2 text-sm" /></div>
          {error ? <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 md:col-span-2">{error}</p> : null}
          <div className="flex justify-end md:col-span-2"><button type="submit" disabled={busy || !subscriptionReference.trim() || !deviceMac.trim() || reason.trim().length < 12 || !evidenceReference.trim()} className="h-11 rounded-lg bg-emerald-700 px-5 text-sm font-semibold text-white disabled:opacity-50">{busy ? "Verifying and issuing…" : "Verify eligibility and issue code"}</button></div>
        </form>
      )}
    </section>
  );
}
