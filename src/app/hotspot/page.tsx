// Heedfx REAL captive portal — public hotspot login page (no session, no gate).
// The NAS (MikroTik hotspot / CoovaChilli) redirects unauthenticated clients
// here with ?nas=&mac=&ip=&dst=[&uamip=&uamport=]. Voucher connect + NAS
// hand-back live in src/lib/hotspot.ts and /api/hotspot/*.
import type { Metadata } from "next";
import CaptivePortalView from "@/components/isp/captive-portal-view";

export const metadata: Metadata = {
  title: "myWorldConnect — Hotspot login",
};

export default function HotspotPage() {
  return <CaptivePortalView />;
}
