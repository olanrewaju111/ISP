"use client";

import { useState } from "react";
import type { Me } from "@/app/page";

export function HotspotServiceRemediationView({ me }: { me: Me }) {
  const [subscriptionReference, setSubscriptionReference] = useState("");
  const [nasCode, setNasCode] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");

  const authorised = me.permissions.includes("*") || me.permissions.includes("hotspot.service_bind");

  async function remediate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!authorised || busy || !confirmed) return;
    setBusy(true); setError(""); setResult("");
    try {
      const response = await fetch("/api/admin/hotspot/service-binding", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ subscriptionReference, nasCode, evidenceReference, reason }),
      });
      const body = await response.json() as { ok?: boolean; error?: string; alreadyBound?: boolean; nasCode?: string; message?: string };
      if (!response.ok || !body.ok) {
        const messages: Record<string, string> = {
          EVIDENCE_NOT_FOUND: "The support ticket reference was not found.",
          NAS_NOT_ELIGIBLE: "Select an online MikroTik NAS with a configured hotspot address.",
          SUBSCRIPTION_NOT_ELIGIBLE: "The subscription, voucher, customer, or service is not eligible for this repair.",
          SERVICE_IDENTITY_NOT_MAC: "The service does not have a valid MAC identity. Manual review is required.",
          SERVICE_ALREADY_BOUND: "The service is already bound to another NAS. This workflow will not move it.",
          IDENTITY_CONFLICT: "Another hotspot service already owns this device identity.",
          STATE_CHANGED: "The record changed during remediation. Reload and investigate before retrying.",
          RATE_LIMITED: "Remediation limit reached. Try again later.",
          FORBIDDEN: "You are not authorised to perform this operation.",
        };
        throw new Error(messages[body.error ?? ""] ?? body.error ?? "Remediation failed.");
      }
      setResult(body.alreadyBound ? "This service is already bound to the selected NAS; no change was made." : body.message ?? "Service binding completed.");
      setSubscriptionReference(""); setNasCode(""); setEvidenceReference(""); setReason(""); setConfirmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Remediation failed.");
    } finally { setBusy(false); }
  }

  if (!authorised) return <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">You are not authorised to remediate hotspot service bindings.</p>;

  return (
    <section className="mx-auto max-w-3xl space-y-5">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-700">Admin · Network operations</p>
        <h1 className="mt-1 text-2xl font-semibold text-slate-950">Hotspot service remediation</h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">Repair a customer-owned HOTSPOT service that was created without its serving NAS binding after a voucher redemption.</p>
      </header>
      <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
        <strong>Controlled repair — not a voucher retry.</strong>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>Only active, unexpired VOUCHER subscriptions with a REDEEMED voucher are eligible.</li>
          <li>Only active HOTSPOT services with a valid MAC identity and no existing NAS binding can be bound.</li>
          <li>The selected NAS must be ONLINE, MikroTik, and have a configured hotspot address.</li>
          <li>No voucher redemption, subscription creation, wallet, agent-sale, or customer ownership data is changed.</li>
          <li>A support ticket and reason are mandatory; the change is transactionally guarded and audited.</li>
        </ul>
      </div>
      {result ? <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">{result}</p> : null}
      <form onSubmit={(event) => void remediate(event)} className="grid gap-4 rounded-2xl border bg-white p-6 shadow-sm">
        <div className="space-y-1.5">
          <label htmlFor="bind-subscription" className="text-sm font-medium">Subscription reference</label>
          <input id="bind-subscription" required maxLength={48} value={subscriptionReference} onChange={(e) => setSubscriptionReference(e.target.value.toUpperCase())} placeholder="HFX-SUB-000005" className="h-11 w-full rounded-lg border px-3 font-mono text-sm" />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="bind-nas" className="text-sm font-medium">Registered NAS code</label>
          <input id="bind-nas" required maxLength={60} value={nasCode} onChange={(e) => setNasCode(e.target.value.toUpperCase())} placeholder="BASE-MWC-CORE-RB5009" className="h-11 w-full rounded-lg border px-3 font-mono text-sm" />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="bind-ticket" className="text-sm font-medium">Support ticket reference</label>
          <input id="bind-ticket" required maxLength={32} value={evidenceReference} onChange={(e) => setEvidenceReference(e.target.value.toUpperCase())} placeholder="TKT-0123" className="h-11 w-full rounded-lg border px-3 font-mono text-sm" />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="bind-reason" className="text-sm font-medium">Reason and verification evidence</label>
          <textarea id="bind-reason" required minLength={12} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className="min-h-28 w-full rounded-lg border px-3 py-2 text-sm" placeholder="Explain the verified customer request and why this service belongs on the selected NAS." />
        </div>
        <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
          <span>I verified the customer/service/NAS association and understand this operation only repairs the NAS binding; it does not redeem or refund the voucher.</span>
        </label>
        {error ? <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{error}</p> : null}
        <div className="flex justify-end">
          <button type="submit" disabled={busy || !confirmed || !subscriptionReference.trim() || !nasCode.trim() || !evidenceReference.trim() || reason.trim().length < 12} className="h-11 rounded-lg bg-emerald-700 px-5 text-sm font-semibold text-white disabled:opacity-50">{busy ? "Validating and binding…" : "Validate and bind service"}</button>
        </div>
      </form>
    </section>
  );
}
