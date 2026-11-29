// SystemSetting reader — runtime defaults for config-driven engines (FR-IAM-010).
// Missing keys are created lazily so new engine knobs work without reseeding.
import { db } from "@/lib/db";

const cache = new Map<string, { value: string; at: number }>();
const TTL = 30_000;

export async function getSetting(key: string, dflt: string, opts?: { category?: string; label?: string }): Promise<string> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  let row = await db.systemSetting.findUnique({ where: { key } });
  if (!row) {
    row = await db.systemSetting.create({
      data: { key, value: dflt, category: opts?.category ?? "GENERAL", label: opts?.label ?? key, updatedBy: "system" },
    }).catch(() => db.systemSetting.findUnique({ where: { key } }));
  }
  const value = row?.value ?? dflt;
  cache.set(key, { value, at: Date.now() });
  return value;
}

export async function getNumberSetting(key: string, dflt: number): Promise<number> {
  const raw = await getSetting(key, String(dflt));
  const n = Number(raw);
  return Number.isFinite(n) ? n : dflt;
}

export function invalidateSetting(key?: string): void {
  if (key) cache.delete(key);
  else cache.clear();
}
