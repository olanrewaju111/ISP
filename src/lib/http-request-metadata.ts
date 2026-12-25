const MAX_QUERY_ENTRIES = 100;
const MAX_QUERY_KEYS = 50;
const SENSITIVE_QUERY_KEY = /(password|passwd|secret|token|voucher|code|email|phone|mobile|msisdn|mac|ip|customer|subscriber|session|auth|credential|reference|url|uri|dst|redirect|return|callback|target)/i;

export type RequestLogMetadata = {
  pathnameLength: number;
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
    if (queryKeys.length >= MAX_QUERY_KEYS) continue;
    if (key.length > 64) {
      queryKeys.push("[REDACTED_KEY]");
      continue;
    }
    if (seenQueryKeys.has(key)) continue;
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
    : ["application/json", "application/x-www-form-urlencoded", "multipart/form-data", "text/plain"].includes(mediaType)
      ? mediaType
      : "other";

  return {
    pathnameLength: pathname.length,
    pathnameOversized: pathname.length > 4096,
    queryEntriesObserved,
    queryEntriesTruncated,
    queryKeys,
    contentType,
  };
}
