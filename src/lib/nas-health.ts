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