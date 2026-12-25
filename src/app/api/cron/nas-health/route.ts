import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { decryptNasSecret } from "@/lib/nas-credentials";
import { fetchPinnedNasHttp } from "@/lib/pinned-http";
import { logEvent } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ProbeResult = "REACHABLE" | "UNREACHABLE" | "NOT_CONFIGURED";

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function authorized(req: NextRequest): boolean {
  const expected = process.env.NAS_HEALTH_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(expected, "utf8");
  return b.length >= 32 && a.length === b.length && timingSafeEqual(a, b);
}

async function probeNas(device: {
  id: string;
  code: string;
  ipAddress: string;
  apiBaseUri: string | null;
  apiUsername: string | null;
  apiSecret: string | null;
}): Promise<ProbeResult> {
  if (!device.apiBaseUri || !device.apiUsername || !device.apiSecret) return "NOT_CONFIGURED";
  try {
    const base = new URL(device.apiBaseUri);
    if (base.protocol !== "https:" || base.username || base.password ||
        base.pathname !== "/" || base.search || base.hash ||
        base.hostname !== device.ipAddress) {
      throw new Error("NAS management origin failed validation");
    }
    const secret = decryptNasSecret(device.apiSecret, `${device.code}:api`);
    if (!secret) return "NOT_CONFIGURED";
    const authorization = Buffer.from(`${device.apiUsername}:${secret}`).toString("base64");
    const response = await fetchPinnedNasHttp(
      `${base.origin}/rest/system/resource`,
      device.ipAddress,
      { method: "GET", headers: { Authorization: `Basic ${authorization}` }, signal: AbortSignal.timeout(8000) },
    );
    if (!response.ok) throw new Error(`RouterOS REST returned HTTP ${response.status}`);
    const payload: unknown = await response.json();
    const version = payload && typeof payload === "object" && "version" in payload &&
      typeof payload.version === "string" ? payload.version.slice(0, 80) : null;
    await db.nASDevice.update({
      where: { id: device.id },
      data: { managementLastSeenAt: new Date(), ...(version ? { softwareVersion: version } : {}) },
    });
    return "REACHABLE";
  } catch (error) {
    logEvent("warn", "nas", "nas.health_probe_failed", {
      nasFingerprint: fingerprint(device.code),
      errorName: error instanceof Error ? error.name : "UNKNOWN",
    });
    return "UNREACHABLE";
  }
}

/** Bounded worker pool: one slow/offline router must not stall the whole fleet. */
async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * POST /api/cron/nas-health
 * Probes only ONLINE MikroTik NAS records with configured RouterOS REST access.
 * Successful probes advance managementLastSeenAt; failures are logged but never silently
 * change the operator-managed NAS status or disrupt subscriber traffic.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  const runId = randomUUID();
  if (!authorized(req)) {
    logEvent("warn", "cron", "nas-health.unauthorized", { runId });
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  logEvent("info", "cron", "nas-health.started", { runId });
  try {
    const devices = await db.nASDevice.findMany({
      where: { status: "ONLINE", vendor: "MIKROTIK" },
      select: { id: true, code: true, ipAddress: true, apiBaseUri: true, apiUsername: true, apiSecret: true },
      orderBy: { code: "asc" },
    });
    const results = await mapLimit(devices, 5, probeNas);
    const summary = {
      checked: devices.length,
      reachable: results.filter((value) => value === "REACHABLE").length,
      unreachable: results.filter((value) => value === "UNREACHABLE").length,
      notConfigured: results.filter((value) => value === "NOT_CONFIGURED").length,
    };
    logEvent(summary.unreachable ? "warn" : "info", "cron", "nas-health.completed", {
      runId, ...summary, durationMs: Date.now() - started,
    });
    return NextResponse.json({ ok: true, ...summary, durationMs: Date.now() - started });
  } catch (error) {
    logEvent("error", "cron", "nas-health.failed", {
      runId, durationMs: Date.now() - started,
      errorName: error instanceof Error ? error.name : "UNKNOWN",
    });
    return NextResponse.json({ error: "NAS health monitoring temporarily unavailable" }, { status: 503 });
  }
}
