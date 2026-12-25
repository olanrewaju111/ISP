import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

export type NasHealthProbeResult = "REACHABLE" | "UNREACHABLE" | "NOT_CONFIGURED";

export function isNasHealthAuthorized(supplied: string | null | undefined, expected: string | null | undefined): boolean {
  const actual = Buffer.from(supplied ?? "", "utf8");
  const secret = Buffer.from(expected ?? "", "utf8");
  return secret.length >= 32 && actual.length === secret.length && timingSafeEqual(actual, secret);
}

/** Accept only the exact registered IPv4 literal over HTTPS, with no URL extras. */
export function validateNasManagementOrigin(raw: string, registeredNasIp: string): URL | null {
  try {
    const url = new URL(raw);
    if (
      isIP(registeredNasIp) !== 4 ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.hostname !== registeredNasIp
    ) return null;
    return url;
  } catch {
    return null;
  }
}

/** Rotate bounded health batches so large NAS fleets are not starved by a fixed first page. */
export function nasHealthBatchOffset(total: number, batchSize: number, minuteBucket: number): number {
  if (!Number.isSafeInteger(total) || total < 0) throw new RangeError("total must be a non-negative safe integer");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("batchSize must be a positive safe integer");
  if (!Number.isSafeInteger(minuteBucket) || minuteBucket < 0) throw new RangeError("minuteBucket must be a non-negative safe integer");
  if (total <= batchSize) return 0;
  return (minuteBucket * batchSize) % total;
}

/** Bounded concurrency while preserving input/result order. */
export async function mapNasHealthLimit<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive safe integer");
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
/** RouterOS REST resource responses can be either an object or a one-row array. */
export function nasSoftwareVersion(payload: unknown): string | null {
  const resource = Array.isArray(payload) ? payload[0] : payload;
  return resource && typeof resource === "object" && "version" in resource &&
    typeof resource.version === "string" ? resource.version.slice(0, 80) : null;
}
