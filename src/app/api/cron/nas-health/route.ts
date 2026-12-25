import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { decryptNasSecret } from "@/lib/nas-credentials";
import { fetchPinnedNasHttp } from "@/lib/pinned-http";
import { fingerprintLogValue, logEvent } from "@/lib/observability";
import { isNasHealthAuthorized, mapNasHealthLimit, nasHealthBatchOffset, validateNasManagementOrigin, type NasHealthProbeResult } from "@/lib/nas-health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type NasProbeDevice = {
  id: string;
  code: string;
  ipAddress: string;
  apiBaseUri: string | null;
  apiUsername: string | null;
  apiSecret: string | null;
};

async function probeNas(device: NasProbeDevice): Promise<NasHealthProbeResult> {
  if (!device.apiBaseUri || !device.apiUsername || !device.apiSecret) return "NOT_CONFIGURED";
  const attemptAt = new Date();
  const attemptId = randomUUID();
  try {
    await db.nASDevice.update({
      where: { id: device.id },
      data: { managementLastAttemptAt: attemptAt, managementLastAttemptId: attemptId, managementLastAttemptResult: "PENDING" },
    });
    const base = validateNasManagementOrigin(device.apiBaseUri, device.ipAddress);
    if (!base) throw new Error("NAS management origin failed validation");
    const secret = decryptNasSecret(device.apiSecret, `${device.code}:api`);
    if (!secret) {
      await db.nASDevice.updateMany({
        where: { id: device.id, managementLastAttemptId: attemptId },
        data: { managementLastAttemptResult: "NOT_CONFIGURED" },
      });
      return "NOT_CONFIGURED";
    }
    if (device.apiUsername.includes(":") || /[\r\n]/.test(device.apiUsername)) {
      throw new Error("NAS management username failed validation");
    }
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
    await db.nASDevice.updateMany({
      // A slower earlier run must not overwrite the result of a newer probe.
      where: { id: device.id, managementLastAttemptId: attemptId },
      data: {
        managementLastAttemptResult: "REACHABLE",
        managementLastSeenAt: new Date(),
        ...(version ? { softwareVersion: version } : {}),
      },
    });
    return "REACHABLE";
  } catch (error) {
    await db.nASDevice.updateMany({
      // Ignore stale completions if another probe has already started.
      where: { id: device.id, managementLastAttemptId: attemptId },
      data: { managementLastAttemptResult: "UNREACHABLE" },
    }).catch(() => undefined);
    logEvent("warn", "nas", "nas.health_probe_failed", {
      nasFingerprint: fingerprintLogValue(device.code),
      errorName: error instanceof Error ? error.name : "UNKNOWN",
    });
    return "UNREACHABLE";
  }
}

/**
 * POST /api/cron/nas-health
 * Management-plane health only: successful probes advance managementLastSeenAt.
 * The operator-managed NAS status and RADIUS lastSeenAt are deliberately untouched.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  const runId = randomUUID();
  const expected = process.env.NAS_HEALTH_CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!isNasHealthAuthorized(supplied, expected)) {
    logEvent("warn", "cron", "nas-health.unauthorized", { runId });
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  logEvent("info", "cron", "nas-health.started", { runId });
  try {
    const where = { status: "ONLINE", vendor: "MIKROTIK" } as const;
    const total = await db.nASDevice.count({ where });
    const batchSize = 50;
    const batchOffset = nasHealthBatchOffset(total, batchSize, Math.floor(Date.now() / 60_000));
    const targets = await db.nASDevice.findMany({
      where,
      select: { id: true, code: true, ipAddress: true, apiBaseUri: true, apiUsername: true, apiSecret: true },
      orderBy: { code: "asc" },
      skip: batchOffset,
      take: batchSize,
    });
    // 20 parallel probes × 8 seconds, at most three waves for a 50-device batch.
    const results = await mapNasHealthLimit(targets, 20, probeNas);
    const summary = {
      total,
      checked: targets.length,
      batchSize,
      batchOffset,
      moreBatches: total > batchSize,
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