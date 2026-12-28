import { createHash } from "node:crypto";

/** Persist only a digest of the client key, scoped to the authenticated staff user. */
export function staffFundingIdempotencyKey(userId: string, raw: unknown): string | null {
  if (
    typeof raw !== "string" ||
    raw.length < 16 ||
    raw.length > 128 ||
    raw.trim() !== raw ||
    !/^[A-Za-z0-9._~-]+$/.test(raw)
  ) return null;
  const digest = createHash("sha256").update(raw).digest("hex");
  return `staff:${userId}:${digest}`;
}
