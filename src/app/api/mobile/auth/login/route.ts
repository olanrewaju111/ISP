// POST /api/mobile/auth/login — customer app login (UI-UX §6.3)
// Adversarial hardening: per-account rate limiting + Secure cookie in production.
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { loginCustomer, CUSTOMER_COOKIE } from "@/lib/customer-auth";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await req.json();
    if (!body.email || !body.password) throw new ApiError("VALIDATION", "email and password are required");
    const email = String(body.email).trim().toLowerCase();
    // Pure per-IP bucket (sweep round 3): the two per-email buckets let a
    // password-spraying attacker rotate targeted addresses at 10/min each,
    // unlimited pairs — one shared IP budget (generous, so NAT offices are not
    // punished) caps the aggregate spray rate.
    await enforceRateLimit(`login:portal-ip:${clientIp(req)}`, 30, 60_000);
    await enforceRateLimit(`login:portal:${clientIp(req)}:${email}`, 10);
    await enforceRateLimit(`login:portal-acct:${email}`, 10); // IP-independent cap (XFF is spoofable)
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    const session = await loginCustomer(String(body.email), String(body.password), body.deviceLabel ? String(body.deviceLabel) : undefined, ip);
    // BR-045 honesty: the response says which older device sessions the cap
    // signed out — a phone that "logged itself out" has an explanation in the
    // payload, not a mystery.
    const res = ok({ token: session.token, expiresAt: session.expiresAt, evictedSessions: session.evicted }, 200);
    res.cookies.set(CUSTOMER_COOKIE, session.token, {
      httpOnly: true, sameSite: "lax", expires: session.expiresAt, path: "/",
      secure: process.env.NODE_ENV === "production",
    });
    return res;
  });
}
