import { createHash } from "node:crypto";

/**
 * RouterOS HotSpot HTTP-CHAP response:
 * MD5(1-byte CHAP ID || UTF-8 password || 16-byte CHAP challenge).
 *
 * Inputs are hex-encoded bytes extracted by the router's login.html template.
 * This helper is server-only; never expose the subscriber's cleartext password
 * in a URL or persist the challenge response.
 */
export function routerOsChapResponse(input: {
  password: string;
  chapIdHex: string;
  chapChallengeHex: string;
}): string {
  const { password, chapIdHex, chapChallengeHex } = input;
  if (!/^[0-9a-fA-F]{2}$/.test(chapIdHex)) {
    throw new Error("Invalid RouterOS CHAP ID");
  }
  if (!/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
    throw new Error("Invalid RouterOS CHAP challenge");
  }
  if (!password || password.length > 128) {
    throw new Error("Invalid RouterOS CHAP password");
  }

  const digestInput = Buffer.concat([
    Buffer.from(chapIdHex, "hex"),
    Buffer.from(password, "utf8"),
    Buffer.from(chapChallengeHex, "hex"),
  ]);
  return createHash("md5").update(digestInput).digest("hex");
}
