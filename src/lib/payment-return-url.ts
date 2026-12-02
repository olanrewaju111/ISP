/** Resolve a provider return URL onto the configured platform origin only. */
export function resolvePlatformReturnUrl(input: string | undefined, base: string): string | null {
  let origin: URL;
  try {
    origin = new URL(base);
  } catch {
    return null;
  }
  const localHttp = origin.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(origin.hostname.replace(/^\[|\]$/g, ""));
  if ((origin.protocol !== "https:" && !localHttp) || origin.username || origin.password) return null;

  const candidate = (input ?? "/").trim() || "/";
  if (candidate.startsWith("//")) return null;
  let target: URL;
  try {
    target = new URL(candidate, origin);
  } catch {
    return null;
  }
  if ((target.protocol !== "https:" && !(localHttp && target.protocol === "http:")) ||
      target.origin !== origin.origin || target.username || target.password) {
    return null;
  }
  return target.toString();
}
