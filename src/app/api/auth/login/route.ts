import { createHash } from "node:crypto";
// POST /api/auth/login — FR-IAM-001/005
// Adversarial hardening: per-account rate limiting (brute force), constant-time
// hash verification with scrypt, transparent legacy-hash upgrade, Secure cookie.
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { createSession, hashPassword, isLegacyHash, recordAuthEvent, verifyPassword, SESSION_COOKIE } from "@/lib/auth";
import { handle, ApiError, ok } from "@/lib/api";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { shouldUseSecureCookie } from "@/lib/auth-cookie";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const body = await req.json().catch(() => null);
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    if (!email || !password) throw new ApiError("VALIDATION", "Email and password are required");
    // brute-force guard: 10 attempts per minute per IP+account. The XFF-derived IP is
    // spoofable when the app port is exposed directly, so a SECOND per-account bucket
    // (IP-independent) holds the line even under IP rotation (L5 sweep finding).
    await enforceRateLimitStrict(`login:staff:${clientIp(req)}:${createHash("sha256").update(email).digest("hex")}`, 10);
    await enforceRateLimitStrict(`login:staff-acct:${createHash("sha256").update(email).digest("hex")}`, 10);

    const user = await db.user.findUnique({ where: { email } });
    if (!user || !await verifyPassword(password, user.passwordHash)) {
      await recordAuthEvent("LOGIN_FAILED", email, false, "Invalid credentials");
      throw new ApiError("INVALID_CREDENTIALS", "Invalid email or password", 401);
    }
    if (user.status !== "ACTIVE") {
      await recordAuthEvent("LOGIN_BLOCKED", email, false, `Account ${user.status}`);
      throw new ApiError("ACCOUNT_INACTIVE", `Account is ${user.status.toLowerCase()}`, 403);
    }

    // FR-AGT-003 deepening: an AGENT-role user is identity-linked to an agency.
    // The agency must be ACTIVE to log in — suspension terminates portal access
    // (purchase AND sale rails) at the front door, not just at purchase time.
    if (user.roleCode === "AGENT") {
      const agency = user.agentId ? await db.agent.findUnique({ where: { id: user.agentId } }) : null;
      if (!agency || agency.status !== "ACTIVE") {
        await recordAuthEvent("LOGIN_BLOCKED", email, false, `Agency ${agency?.status ?? "MISSING"}`);
        throw new ApiError("AGENT_INACTIVE", `Agency account is ${(agency?.status ?? "unlinked").toLowerCase()} — contact myWorldConnect support`, 403);
      }
    }

    // Upgrade legacy hashes with compare-and-swap. A concurrent password
    // reset must not be overwritten by a login that verified the old hash.
    let authenticatedPasswordHash = user.passwordHash;
    if (isLegacyHash(user.passwordHash)) {
      authenticatedPasswordHash = await hashPassword(password);
      const upgraded = await db.user.updateMany({
        where: { id: user.id, passwordHash: user.passwordHash, status: "ACTIVE" },
        data: { passwordHash: authenticatedPasswordHash },
      });
      if (upgraded.count !== 1) throw new ApiError("INVALID_CREDENTIALS", "Credentials changed; please sign in again", 401);
    }

    const { token, expiresAt, evicted } = await createSession(
      user.id,
      req.headers.get("user-agent") ?? undefined,
      authenticatedPasswordHash,
      user.roleCode,
      user.agentId,
      clientIp(req),
    );
    await recordAuthEvent("LOGIN_SUCCESS", email, true, `Role ${user.roleCode}${evicted ? ` — BR-045 cap evicted ${evicted} older session(s)` : ""}`);

    const res = ok({
      user: { id: user.id, name: user.name, email: user.email, role: user.roleCode, agentId: user.agentId },
      expiresAt,
      evictedSessions: evicted,
    });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true, sameSite: "lax", path: "/", expires: expiresAt,
      secure: shouldUseSecureCookie(),
    });
    return res;
  });
}
