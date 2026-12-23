import { createHash } from "node:crypto";
// POST /api/mobile/auth/register — customer self-registration (UI-UX §6.3, FR-CUS-001/004)
// BR-044: the code is dispatched to the customer's contacts (Commtunnel WhatsApp
// when a phone is on file, email always) and the response carries the MASKED
// delivery summary. The code itself is echoed ONLY under the dev OTP gate
// (HFX_EXPOSE_OTP_IN_RESPONSE=1, or non-production builds), at issue time —
// codes are hashed at rest, so there is no storage peek to leak.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { otpEchoEnabled, registerCustomerIdentity } from "@/lib/customer-auth";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    await enforceRateLimitStrict(`register:${clientIp(req)}`, 10);
    const body = await req.json();
    // Per-EMAIL bucket (adversarial sweep): XFF rotation defeated the per-IP
    // limit and scripted registration minted unlimited portal identities.
    const regEmail = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
    if (regEmail) await enforceRateLimitStrict(`register-email:${createHash("sha256").update(regEmail).digest("hex")}`, 4);
    const result = await registerCustomerIdentity({
      name: String(body.name ?? ""),
      email: String(body.email ?? ""),
      password: String(body.password ?? ""),
      phone: body.phone ? String(body.phone) : undefined,
      area: body.area ? String(body.area) : undefined,
      address: body.address ? String(body.address) : undefined,
      type: body.type ? String(body.type) : undefined,
    });
    return ok({
      accountId: result.accountId,
      verificationRequired: true,
      // BR-044 delivery summary — recipients masked, no code, honest FAILED legs
      delivery: result.delivery,
      // dev delivery — echo at issue time only
      ...(otpEchoEnabled() ? { devVerificationCode: result.verifyCode } : {}),
    }, 201);
  });
}
