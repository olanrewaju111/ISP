// Adversarial hardening — rate limiter with pluggable stores.
// Applied to authentication endpoints (staff/portal login, register, reset).
//
// Store selection:
//   • default: per-process in-memory buckets (single-node lab deployment,
//     resets on process restart — acceptable for the dev/lab profile);
//   • REDIS_URL set: fixed-window counters live in Redis (INCR + PEXPIRE),
//     so limits hold across instances/workers (production profile, TRD §16).
//     Non-sensitive calls may degrade to memory after logging once; strict
//     OTP, voucher and reconnect routes fail closed during Redis outages.
// Fixed-window semantics and verdicts are identical in both stores.
import { NextRequest } from "next/server";
import { RedisClient } from "@/lib/resp";
import { logEvent } from "@/lib/observability";

export type RateVerdict = { ok: boolean; retryAfterSec: number; remaining: number };

// ---------------------------------------------------------------- memory store
const buckets = new Map<string, { count: number; resetAt: number }>();
const MEMORY_BUCKET_CAP = 5000;

function evictMemoryBuckets(now: number): void {
  if (buckets.size <= MEMORY_BUCKET_CAP) return;
  // Keys embed caller-supplied emails/IPs — without eviction a key-spray attack
  // grows the map without bound (L5 sweep finding). Drop expired first, then
  // oldest-inserted until under the cap.
  for (const [k, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(k);
  }
  let excess = buckets.size - MEMORY_BUCKET_CAP;
  if (excess > 0) {
    for (const k of buckets.keys()) {
      if (excess-- <= 0) break;
      buckets.delete(k);
    }
  }
}

function memoryHit(key: string, limit: number, windowMs: number, now: number): RateVerdict {
  evictMemoryBuckets(now);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSec: 0, remaining: limit - 1 };
  }
  b.count += 1;
  if (b.count > limit) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)), remaining: 0 };
  }
  return { ok: true, retryAfterSec: 0, remaining: limit - b.count };
}

// ---------------------------------------------------------------- redis store
const KEY_PREFIX = "hfx:rl:";

let redis: RedisClient | null = null;
let redisBrokenUntil = 0;
let redisWarned = false;

function redisUrl(): string | null {
  return process.env.REDIS_URL || process.env.HFX_REDIS_URL || null;
}

async function redisHit(key: string, limit: number, windowMs: number, now: number): Promise<RateVerdict> {
  const rkey = `${KEY_PREFIX}${key}`;
  const count = await redis!.incr(rkey);
  let ttlMs = 0;
  if (count === 1) {
    // First hit in the window arms the expiry (fixed window).
    await redis!.pexpire(rkey, windowMs);
    ttlMs = windowMs;
  } else {
    ttlMs = await redis!.pttl(rkey);
    if (ttlMs < 0) {
      // Self-heal: a key left without TTL (e.g. a lost PEXPIRE) must not pin
      // the bucket forever — re-arm it and treat the window as fresh.
      await redis!.pexpire(rkey, windowMs);
      ttlMs = windowMs;
    }
  }
  const resetAt = now + Math.max(0, ttlMs);
  if (count > limit) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)), remaining: 0 };
  }
  void resetAt;
  return { ok: true, retryAfterSec: 0, remaining: limit - count };
}

/** True when the Redis store is configured and not currently degraded. */
export function redisStoreActive(): boolean {
  return redisUrl() !== null && Date.now() >= redisBrokenUntil;
}

// ---------------------------------------------------------------- public API
export async function rateLimitAsync(key: string, limit: number, windowMs = 60_000): Promise<RateVerdict> {
  const now = Date.now();
  const url = redisUrl();
  if (url && redisStoreActive()) {
    try {
      if (!redis) redis = new RedisClient(url);
      return await redisHit(key, limit, windowMs, now);
    } catch (err) {
      // Non-sensitive callers may degrade to memory; security-sensitive callers
      // use enforceRateLimitStrict and fail closed instead.
      redisBrokenUntil = now + 30_000;
      if (!redisWarned) {
        redisWarned = true;
        // Redis client errors can embed connection URLs or endpoint details.
        // Keep the operational signal without serializing provider/client text.
        logEvent("warn", "security", "rate_limit.redis_fallback", {
          fallback: "in_process",
          retryAfterSeconds: 30,
          errorClass: err instanceof Error ? "Error" : "UNKNOWN",
        });
      }
    }
  }
  return memoryHit(key, limit, windowMs, now);
}

/** Sync flavour preserved for call sites that cannot await (legacy route code). */
export function rateLimit(key: string, limit: number, windowMs = 60_000): RateVerdict {
  return memoryHit(key, limit, windowMs, Date.now());
}

/**
 * Client address supplied by the trusted host Nginx reverse proxy.
 * Nginx must overwrite X-Real-IP with $remote_addr. The app port is bound to
 * loopback in production Compose, so untrusted clients cannot inject this
 * header directly; never trust X-Forwarded-For here.
 */
export function clientIp(req: NextRequest): string {
  const raw = req.headers.get("x-real-ip")?.trim() ?? "";
  // Avoid attacker-controlled arbitrary strings becoming unbounded limiter keys.
  return raw && raw.length <= 64 && /^[0-9a-fA-F:.]+$/.test(raw) ? raw : "local";
}

/** Throws 429 RATE_LIMITED when the bucket is exhausted. */
export async function enforceRateLimit(key: string, limit: number, windowMs = 60_000): Promise<void> {
  const v = await rateLimitAsync(key, limit, windowMs);
  if (!v.ok) {
    throw Object.assign(new Error(`Too many attempts — retry in ${v.retryAfterSec}s`), {
      code: "RATE_LIMITED",
      status: 429,
    });
  }
}

/**
 * Security-sensitive endpoints use this fail-closed variant. In production,
 * Redis is the shared rate-limit authority; falling back to per-process memory
 * during an outage would let requests spread across replicas to bypass limits.
 * Local development without Redis retains the bounded memory implementation.
 */
export async function enforceRateLimitStrict(key: string, limit: number, windowMs = 60_000): Promise<void> {
  const url = redisUrl();
  if (!url) {
    if (process.env.NODE_ENV === "production") {
      throw Object.assign(new Error("Rate-limit service is unavailable"), {
        code: "RATE_LIMIT_UNAVAILABLE",
        status: 503,
      });
    }
    const local = memoryHit(key, limit, windowMs, Date.now());
    if (!local.ok) {
      throw Object.assign(new Error(`Too many attempts — retry in ${local.retryAfterSec}s`), {
        code: "RATE_LIMITED",
        status: 429,
      });
    }
    return;
  }

  const now = Date.now();
  if (now < redisBrokenUntil) {
    throw Object.assign(new Error("Rate-limit service is temporarily unavailable"), {
      code: "RATE_LIMIT_UNAVAILABLE",
      status: 503,
    });
  }
  let verdict: RateVerdict;
  try {
    if (!redis) redis = new RedisClient(url);
    verdict = await redisHit(key, limit, windowMs, now);
  } catch {
    redisBrokenUntil = now + 30_000;
    if (!redisWarned) {
      redisWarned = true;
      logEvent("error", "security", "rate_limit.redis_unavailable", { action: "fail_closed", retryAfterSeconds: 30 });
    }
    throw Object.assign(new Error("Rate-limit service is temporarily unavailable"), {
      code: "RATE_LIMIT_UNAVAILABLE",
      status: 503,
    });
  }
  if (!verdict.ok) {
    throw Object.assign(new Error(`Too many attempts — retry in ${verdict.retryAfterSec}s`), {
      code: "RATE_LIMITED",
      status: 429,
    });
  }
}

/** Test/reset seam — drops all in-memory buckets and closes the Redis client. */
export function resetRateLimiter(): void {
  buckets.clear();
  redis?.close();
  redis = null;
  redisBrokenUntil = 0;
  redisWarned = false;
}
