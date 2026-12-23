import { createHash } from "node:crypto";
// POST /api/mobile/auth/verify — contact verification (FR-CUS-004) and
// password reset completion (FR-IAM-006 equivalent for the portal).
// Adversarial hardening: this endpoint completes PASSWORD RESETS — without a
// rate limit a 6-digit code (10^6 space, 15-min TTL) is guessable in minutes.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { verifyContactCode, resetPassword } from "@/lib/customer-auth";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const body = await req.json();
    const email = String(body.email ?? "").trim().toLowerCase();
    const code = String(body.code ?? "");
    if (!email || !code) throw new ApiError("VALIDATION", "email and code are required");
    // Two buckets: per IP+email (spoofable via XFF) AND per account alone — the
    // per-account cap holds even when the attacker rotates IPs (L5 sweep finding).
    await enforceRateLimitStrict(`verify:ip:${clientIp(req)}:${createHash("sha256").update(email).digest("hex")}`, 10, 60_000);
    await enforceRateLimitStrict(`verify:acct:${createHash("sha256").update(email).digest("hex")}`, 5, 60_000);
    if (body.mode === "password_reset") {
      if (!body.newPassword) throw new ApiError("VALIDATION", "newPassword is required");
      await resetPassword(email, code, String(body.newPassword));
      return ok({ verified: true, passwordReset: true });
    }
    await verifyContactCode(email, code);
    return ok({ verified: true });
  });
}
