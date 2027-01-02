import { RedisClient } from "@/lib/resp";

type Bucket = { count: number; resetAt: number };
const memory = new Map<string, Bucket>();
const PREFIX = "hfx:radius-secret-fail:";
const WINDOW_MS = 60_000;
const PER_IP_LIMIT = 10;
const GLOBAL_LIMIT = 60;
let redis: RedisClient | null = null;
let redisEndpoint: string | null = null;
let brokenUntil = 0;
let brokenEndpoint: string | null = null;

function redisUrl(): string | null {
  return process.env.REDIS_URL || process.env.HFX_REDIS_URL || null;
}

function memoryCount(key: string): number {
  const now = Date.now();
  const current = memory.get(key);
  if (!current || current.resetAt <= now) {
    memory.set(key, { count: 0, resetAt: now + WINDOW_MS });
    return 0;
  }
  return current.count;
}

function memoryFailure(key: string): void {
  const now = Date.now();
  const current = memory.get(key);
  if (!current || current.resetAt <= now) memory.set(key, { count: 1, resetAt: now + WINDOW_MS });
  else current.count += 1;
  if (memory.size > 5000) {
    for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k);
    while (memory.size > 5000) memory.delete(memory.keys().next().value!);
  }
}

async function client(): Promise<RedisClient | null> {
  const url = redisUrl();
  // A changed endpoint is a new failure domain: discard the old connection
  // and its cooldown before deciding whether the new endpoint may be used.
  if (redisEndpoint !== url) {
    redis?.close();
    redis = null;
    redisEndpoint = null;
    brokenUntil = 0;
    brokenEndpoint = null;
  }
  if (!url) {
    if (process.env.NODE_ENV === "production") throw new Error("RADIUS_RATE_LIMIT_UNAVAILABLE");
    return null;
  }
  if (brokenEndpoint === url && Date.now() < brokenUntil) throw new Error("RADIUS_RATE_LIMIT_UNAVAILABLE");
  if (!redis) {
    redis = new RedisClient(url);
    redisEndpoint = url;
  }
  return redis;
}

// Atomic read/check and atomic failure increment+expiry. The two scripts are
// intentionally separate: only an invalid secret consumes the failure budget.
const CHECK = "local a=tonumber(redis.call('GET',KEYS[1]) or '0'); local b=tonumber(redis.call('GET',KEYS[2]) or '0'); if a>tonumber(ARGV[1]) or b>tonumber(ARGV[2]) then return 0 else return 1 end";
const FAIL = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; local g=redis.call('INCR',KEYS[2]); if g==1 then redis.call('PEXPIRE',KEYS[2],ARGV[1]) end; return {n,g}";

async function evalScript(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
  const endpointAtStart = redisUrl();
  let commandClient: RedisClient | null = null;
  try {
    const r = await client();
    if (!r) return null;
    commandClient = r;
    return await r.eval(script, keys, args);
  } catch (error) {
    // A command against an old endpoint may fail after another request has
    // rotated the configured URL. Never poison the replacement endpoint's
    // cooldown with a stale connection failure.
    if (commandClient && redis === commandClient && endpointAtStart && redisEndpoint === endpointAtStart && redisUrl() === endpointAtStart) {
      brokenEndpoint = endpointAtStart;
      brokenUntil = Date.now() + 30_000;
    }
    throw error;
  }
}

export async function radiusSecretGate(ip: string): Promise<{ allowed: boolean }> {
  const perIpKey = PREFIX + "ip:" + ip;
  const globalKey = PREFIX + "global";
  const result = await evalScript(CHECK, [perIpKey, globalKey], [PER_IP_LIMIT, GLOBAL_LIMIT]);
  if (result === null) {
    return { allowed: memoryCount(perIpKey) <= PER_IP_LIMIT && memoryCount(globalKey) <= GLOBAL_LIMIT };
  }
  const verdict = typeof result === "number"
    ? result
    : Buffer.isBuffer(result) || typeof result === "string"
      ? Number(result.toString())
      : Number.NaN;
  if (verdict !== 0 && verdict !== 1) {
    throw new Error("RADIUS_RATE_LIMIT_INVALID_RESPONSE");
  }
  return { allowed: verdict === 1 };
}

export async function noteRadiusSecretFailure(ip: string): Promise<void> {
  const perIpKey = PREFIX + "ip:" + ip;
  const globalKey = PREFIX + "global";
  const result = await evalScript(FAIL, [perIpKey, globalKey], [WINDOW_MS]);
  if (result === null) {
    memoryFailure(perIpKey);
    memoryFailure(globalKey);
  }
}
