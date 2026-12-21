import type { Metadata } from "next";
import HotspotRecoveryView from "@/components/isp/hotspot-recovery-view";

export const metadata: Metadata = { title: "MyWorldConnect — Recover hotspot access" };

export default function HotspotRecoveryPage() {
  return <HotspotRecoveryView />;
}
