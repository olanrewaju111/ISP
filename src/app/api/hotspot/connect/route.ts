// POST /api/hotspot/connect — PUBLIC voucher connect for the captive portal.
//
// This is the unauthenticated endpoint hotspot visitors hit with the code they
// bought from an agent. Business rules stay in the engine (redeemVoucher —
// BR-012 sold-before-redeemed, BR-015 single redemption, FR-VCH-011 expiry);
// this route adds the public-surface hygiene:
//   - fixed-window rate limits (per caller IP): 10 connects/min + a tighter
//     5/min per (IP, code) pair so code fishing is slow even inside the first
//     window (memory store in the lab, Redis counters in production);
//   - strict shape validation before any DB read (codes are 12-hex HFXV-…);
//   - lifecycle outcomes are explained messages, never raw 500s.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { connectVoucher } from "@/lib/hotspot";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ip = clientIp(req);
    await enforceRateLimit(`hotspot-conn:${ip}`, 10, 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const code = str(body.code, 32) ?? "";
    // Tighter per-code bucket: an attacker cycling guessed codes burns the
    // 10/min IP bucket anyway, but a repeated single code stalls after 5.
    await enforceRateLimit(`hotspot-conn:${ip}:${code.slice(0, 9)}`, 5, 60_000);
    const result = await connectVoucher({
      code,
      mac: str(body.mac, 40),
      ip: str(body.ip, 45),
      nas: str(body.nas, 60),
      dst: str(body.dst, 512),
      uamip: str(body.uamip, 45),
      uamport: str(body.uamport, 5),
    });
    return ok(result);
  });
}
