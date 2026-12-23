import { isIP } from "node:net";
// RADIUS Change-of-Authorization (RFC 5176) wire helpers — pure functions only
// (no db / no side effects) so the unit suite can exercise them directly.
//
// Security model (adversarial sweep): an unauthenticated one-byte UDP datagram
// starting with 0x2C (CoA-ACK code) previously resolved a dispatch as SUCCESS —
// any off-path host able to spoof a datagram could fabricate enforcement
// receipts (BR-037 reconciliation corrupted). Per RFC 5176 §4.2 the NAS answers
// with a Response Authenticator:
//
//   ResponseAuth = MD5( Code + Identifier + Length + RequestAuth + Attributes + Secret )
//
// The dispatch socket therefore VALIDATES the Response Authenticator (HMAC-
// equivalent keyed construction using the shared CoA secret) before trusting an
// ACK/NAK, and silently ignores datagrams that fail validation (waiting for the
// genuine reply until the timeout window closes).
import { createHash, timingSafeEqual } from "node:crypto";

export const COA_ACK = 44;
export const COA_NAK = 45;
// RFC 5176 §3: a Disconnect-Request (40) is answered by Disconnect-ACK (41) /
// Disconnect-NAK (42) — the previous validator knew only the CoA pair, so the
// platform's Disconnect dispatches ignored the NAS's genuine ACK and timed out
// (found wiring the physical MikroTik bench NAS, §23).
export const DISCONNECT_ACK = 41;
export const DISCONNECT_NAK = 42;
const RFC5176_RESPONSES = new Set([COA_ACK, COA_NAK, DISCONNECT_ACK, DISCONNECT_NAK]);

/**
 * Validate a CoA-ACK/NAK Response Authenticator (RFC 5176 §4.2).
 * `msg` is the full response datagram; `requestAuth` is the 16-byte Request
 * Authenticator sent in the CoA-Request; `secret` is the shared CoA secret.
 */
export function coaAckAuthenticatorValid(msg: Buffer, requestAuth: Buffer, secret: string, expectedIdentifier: number): boolean {
  if (msg.length < 20 || requestAuth.length !== 16 ||
      !Number.isInteger(expectedIdentifier) || expectedIdentifier < 0 || expectedIdentifier > 255 ||
      msg[1] !== expectedIdentifier || msg.readUInt16BE(2) !== msg.length) return false;
  const code = msg[0];
  if (!RFC5176_RESPONSES.has(code)) return false;
  const expected = createHash("md5")
    .update(msg.subarray(0, 4)) // Code + Identifier + Length
    .update(requestAuth)
    .update(msg.subarray(20)) // response Attributes
    .update(secret, "ascii")
    .digest();
  const given = msg.subarray(4, 20); // Response Authenticator field
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * A valid Response-Authenticator proves knowledge of the shared secret, but
 * does not prove which NAS sent the UDP datagram when multiple NAS devices
 * share a secret. Require the reply's observed source IP to be the exact
 * registered destination NAS as a second, independent peer check.
 */
export function coaResponsePeerMatches(expectedNasIp: string, remoteAddress: string): boolean {
  return isIP(expectedNasIp) === 4 &&
    isIP(remoteAddress) === 4 &&
    expectedNasIp === remoteAddress;
}

/** Max RADIUS attribute value length (length byte is 1-byte: 2 + value ≤ 255). */
export const MAX_RADIUS_ATTR_VALUE = 253;

/** Clamp an attribute value to the RFC wire limit — over-long values wrap the length byte and corrupt the packet. */
export function clampAttrValue(value: Buffer): Buffer {
  return value.length > MAX_RADIUS_ATTR_VALUE ? value.subarray(0, MAX_RADIUS_ATTR_VALUE) : value;
}
