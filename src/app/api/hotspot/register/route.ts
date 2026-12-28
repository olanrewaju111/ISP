import { createHash } from "node:crypto";
// POST /api/hotspot/register — PUBLIC walk-in self-registration on the captive
// portal (Runbook §25). The hotspot plane is account-less by design — the
// device MAC is the identity — but a walk-in who wants her usage, codes and
// online purchases to belong to HER (instead of the shared walk-in record)
// creates a real customer account right here. The device is linked in the
// same request: its HOTSPOT service is provisioned under the new account (or
// re-parented from the walk-in account when the device already went online),
// so every future voucher activation on this device lands in the customer's
// own history (FR-CUS-001/004 identity rails, shared with the mobile app).
//
// Public-surface hygiene mirrors /api/mobile/auth/register and the other
// /api/hotspot/* routes:
//   - rate limits: 5/min per caller IP + 4/min per email (registration spam
//     and identity minting both stall — the mobile register adversarial sweep);
//   - account creation reuses registerCustomerIdentity verbatim (scrypt hash,
//     atomic Customer+Account+Wallet, OTP contact verification, length caps);
//   - the customer type is fixed to HOTSPOT — portal sign-ups are hotspot
//     customers; RESIDENTIAL/SME/ENTERPRISE stay staff/app-controlled;
//   - device linking is MAC-backed only (NAS redirects always carry ?mac= —
//     IP/PORTAL fallback identities are lab-only and never link).
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { otpEchoEnabled, registerCustomerIdentity } from "@/lib/customer-auth";
import { ensureWalkinProvision } from "@/lib/hotspot";
import { normalizeHotspotClientMac } from "@/lib/hotspot-mac";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const ip = clientIp(req);
    await enforceRateLimitStrict(`hotspot-register:${ip}`, 5, 60_000);
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const email = str(body.email, 200)?.toLowerCase() ?? "";
    if (email) await enforceRateLimitStrict(`hotspot-register-email:${createHash("sha256").update(email).digest("hex")}`, 4, 60_000);

    const result = await registerCustomerIdentity({
      name: String(body.name ?? ""),
      email,
      password: String(body.password ?? ""),
      phone: str(body.phone, 30) ?? undefined,
      type: "HOTSPOT", // portal sign-ups are hotspot customers by definition
    });

    // Device linking — same identity the connect flow uses, MAC-backed only.
    const deviceMac = normalizeHotspotClientMac(str(body.mac, 40));
    const nas = str(body.nas, 60);
    let linked = false;
    let provisioned = false;
    let device: string | null = null;
    if (deviceMac) {
      device = deviceMac;
      const prov = await ensureWalkinProvision(deviceMac, nas, {
        accountId: result.accountId,
        accountNumber: result.accountNumber,
      });
      provisioned = prov.provisioned;
      const svc = await db.service.findUnique({
        where: { id: prov.serviceId },
        select: { customerAccountId: true },
      });
      // Honest linkage semantics: claimed/provisioned here, or the service was
      // ALREADY owned by this account (repeat registration) — anything else
      // (service owned by a different customer) reports unlinked.
      linked = svc?.customerAccountId === result.accountId;
    }

    return ok({
      accountNumber: result.accountNumber,
      device,
      linked,
      provisioned,
      verificationRequired: true,
      // BR-044 delivery summary — recipients masked, no code, honest FAILED legs
      delivery: result.delivery,
      // dev delivery — echo at issue time only
      ...(otpEchoEnabled() ? { devVerificationCode: result.verifyCode } : {}),
    }, 201);
  });
}
