import { PrismaClient } from './prisma-client'
import { createHash } from 'node:crypto'
import { isLogEnabled, logEvent } from '@/lib/observability'

const globalForPrisma = globalThis as unknown as {
  __hfxPrisma?: InstanceType<typeof PrismaClient>
  __hfxPrismaObservabilityBound?: boolean
}

function makeClient(): InstanceType<typeof PrismaClient> {
  return new PrismaClient({
    log: [
      { emit: "event", level: "error" },
      { emit: "event", level: "warn" },
      { emit: "event", level: "query" },
    ],
  });
}
export const db = globalForPrisma.__hfxPrisma ?? makeClient()

// Record query fingerprints/timings only; never persist raw SQL parameters.
if (!globalForPrisma.__hfxPrismaObservabilityBound) {
  const eventClient = db as unknown as { $on(event: "query", callback: (event: { params: string; duration: number; target: string; query: string }) => void): void; $on(event: "error" | "warn", callback: (event: { message: string; target: string }) => void): void };
  eventClient.$on("query", (event) => {
    // Query events can be high-volume. Do not hash SQL or parse parameter
    // payloads unless debug database logging is explicitly enabled.
    if (!isLogEnabled("database") || (process.env.HFX_LOG_LEVEL ?? "info").toLowerCase() !== "debug") return;
    const params = event.params ?? "";
    logEvent("debug", "database", "prisma.query", {
      durationMs: event.duration,
      target: event.target,
      queryFingerprint: createHash("sha256").update(event.query).digest("hex").slice(0, 20),
      queryLength: event.query.length,
      parameterBytes: Buffer.byteLength(params, "utf8"),
      parameterCount: (() => {
        try { const parsed = JSON.parse(params); return Array.isArray(parsed) ? parsed.length : 1; }
        catch { return params ? 1 : 0; }
      })(),
    });
  });
  eventClient.$on("error", (event) => logEvent("error", "database", "prisma.error", { messageFingerprint: createHash("sha256").update(event.message).digest("hex").slice(0, 16), messageLength: event.message.length, target: event.target }));
  eventClient.$on("warn", (event) => logEvent("warn", "database", "prisma.warn", { messageFingerprint: createHash("sha256").update(event.message).digest("hex").slice(0, 16), messageLength: event.message.length, target: event.target }));
  
  globalForPrisma.__hfxPrismaObservabilityBound = true;
}
if (process.env.NODE_ENV !== "production") globalForPrisma.__hfxPrisma = db
