// Session-token digest at rest (sweep round 3). OTPs are already hashed at
// rest (BR-044) but LIVE session tokens used to be stored verbatim — a DB dump
// yielded immediately usable credentials for the lifetime of the session
// (14 days for the customer portal). Tokens are now stored as `s1:<sha256>`;
// lookups hash the presented token and match the digest, falling back to a
// plaintext row (legacy sessions minted before this change) and upgrading it
// on first successful read — no mass logout on deploy.
import { createHash } from "node:crypto";

const DIGEST_PREFIX = "s1:";

/** The value stored in the session table's token column. */
export function hashSessionToken(token: string): string {
  return DIGEST_PREFIX + createHash("sha256").update(token).digest("hex");
}

/** A stored token row is a digest iff it carries the prefix (legacy rows are bare hex). */
export function isSessionDigest(stored: string): boolean {
  return stored.startsWith(DIGEST_PREFIX);
}
