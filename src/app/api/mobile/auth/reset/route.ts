import { createHash } from "node:crypto";
// POST /api/mobile/auth/reset — request a password reset code (FR-IAM-006 equivalent).
// Anti-enumeration: identical response for known and unknown emails. BR-044: the
// code rides the Commtunnel WhatsApp/email legs to the contacts already on file;
// the response carries only the masked delivery summary. The code is echoed ONLY
// under the dev OTP gate (HFX_EXPOSE_OTP_IN_RESPONSE=1 / non-production), at
// ISSUE time — codes are hashed at rest, so there is no storage peek to leak.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { otpEchoEnabled, requestPasswordReset } from "@/lib/customer-auth";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    await enforceRateLimitStrict(`reset:${clientIp(req)}`, 5);
    const body = await req.json();
    const email = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
    // Per-ACCOUNT bucket (adversarial sweep): the per-IP limit alone is defeated
    // by XFF rotation, and each hit OVERWRITES the victim's pending reset code —
    // a reset-bombing channel that also invalidated legitimate in-flight resets.
    if (email) await enforceRateLimitStrict(`reset-email:${createHash("sha256").update(email).digest("hex")}`, 3);
    const result = email
      ? await requestPasswordReset(email)
      : { code: null as string | null, delivery: [] };
    const devCode = otpEchoEnabled() && result.code ? result.code : null;
    return ok({ requested: true, delivery: result.delivery, ...(devCode ? { devVerificationCode: devCode } : {}) });
  });
}
