import { createHash } from "node:crypto";

const MAX_QUERY_ENTRIES = 100;
const MAX_QUERY_KEYS = 50;
const SENSITIVE_QUERY_KEY = /(password|passwd|secret|token|voucher|code|email|phone|mobile|msisdn|mac|ip|customer|subscriber|session|auth|credential|reference)/i;

export type RequestLogMetadata = {
  pathnameLength: number;
  pathnameFingerprint: string | null;
  pathnameOversized: boolean;
  queryEntriesObserved: number;
  queryEntriesTruncated: boolean;
  queryKeys: string[];
  contentType: string;
};

/** Return bounded request metadata without exposing raw paths, values, or arbitrary headers. */
export function requestLogMetadata(
  pathname: string,
  searchParams: URLSearchParams,
  rawContentType: string | null,
): RequestLogMetadata {
  const queryIterator = searchParams.keys();
  const queryKeys: string[] = [];
  const seenQueryKeys = new Set<string>();
  let queryEntriesObserved = 0;
  let queryEntriesTruncated = false;

  while (queryEntriesObserved < MAX_QUERY_ENTRIES) {
    const next = queryIterator.next();
    if (next.done) break;
    queryEntriesObserved++;
    const key = next.value;
    if (seenQueryKeys.has(key) || queryKeys.length >= MAX_QUERY_KEYS) continue;
    seenQueryKeys.add(key);
    queryKeys.push(
      /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) && !SENSITIVE_QUERY_KEY.test(key)
        ? key
        : "[REDACTED_KEY]",
    );
  }
  if (queryEntriesObserved === MAX_QUERY_ENTRIES) {
    queryEntriesTruncated = !queryIterator.next().done;
  }

  const mediaType = rawContentType?.slice(0, 128).split(";", 1)[0].trim().toLowerCase() ?? "";
  const contentType = !rawContentType
    ? "missing"
    : /^(application\/[a-z0-9!#$&^_.+-]+|multipart\/form-data|text\/plain|application\/x-www-form-urlencoded)$/.test(mediaType)
      ? mediaType
      : "other";

  return {
    pathnameLength: pathname.length,
    pathnameFingerprint: pathname.length <= 4096
      ? createHash("sha256").update(pathname).digest("hex").slice(0, 16)
      : null,
    pathnameOversized: pathname.length > 4096,
    queryEntriesObserved,
    queryEntriesTruncated,
    queryKeys,
    contentType,
  };
}
