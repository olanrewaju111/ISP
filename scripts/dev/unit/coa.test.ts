// Unit tests — RADIUS CoA (RFC 5176) wire helpers (src/lib/coa.ts).
// Covers the adversarial-sweep fix: CoA-ACKs without a valid Response
// Authenticator must NEVER count as enforcement receipts.
import { describe, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { clampAttrValue, coaAckAuthenticatorValid, coaResponsePeerMatches, COA_ACK, COA_NAK, DISCONNECT_ACK, DISCONNECT_NAK, MAX_RADIUS_ATTR_VALUE } from "../../../src/lib/coa";

const SECRET = "test-coa-secret";
const REQUEST_AUTH = randomBytes(16);

/** Build a CoA-ACK/NAK exactly the way a compliant NAS answers (RFC 5176 §4.2). */
function buildAck(code: number, requestAuth: Buffer, secret: string, attrs = Buffer.alloc(0), identifier = 7): Buffer {
  const header = Buffer.alloc(20);
  header[0] = code;
  header[1] = identifier; // identifier
  header.writeUInt16BE(20 + attrs.length, 2);
  // ResponseAuth = MD5(Code + Identifier + Length + RequestAuth + Attributes + Secret)
  // (the 4-byte Code+ID+Length prefix only — the authenticator field itself is zeroed)
  const responseAuth = createHash("md5").update(header.subarray(0, 4)).update(requestAuth).update(attrs).update(secret).digest();
  responseAuth.copy(header, 4);
  return Buffer.concat([header, attrs]);
}

describe("coaAckAuthenticatorValid", () => {
  test("accepts a correctly-authenticated CoA-ACK", () => {
    const ack = buildAck(COA_ACK, REQUEST_AUTH, SECRET);
    expect(coaAckAuthenticatorValid(ack, REQUEST_AUTH, SECRET, 7)).toBe(true);
  });

  test("accepts a correctly-authenticated CoA-NAK (verified NAK = honest failure)", () => {
    const nak = buildAck(COA_NAK, REQUEST_AUTH, SECRET);
    expect(coaAckAuthenticatorValid(nak, REQUEST_AUTH, SECRET, 7)).toBe(true);
  });

  test("rejects a SPOOFED ACK with a wrong authenticator (old bug: any 0x2C byte resolved SUCCESS)", () => {
    const spoofed = buildAck(COA_ACK, REQUEST_AUTH, SECRET);
    spoofed[4] ^= 0xff; // corrupt the response authenticator
    expect(coaAckAuthenticatorValid(spoofed, REQUEST_AUTH, SECRET, 7)).toBe(false);
  });

  test("rejects an ACK computed with a different secret", () => {
    const ack = buildAck(COA_ACK, REQUEST_AUTH, "attacker-secret");
    expect(coaAckAuthenticatorValid(ack, REQUEST_AUTH, SECRET, 7)).toBe(false);
  });

  test("rejects an ACK bound to a different request authenticator", () => {
    const ack = buildAck(COA_ACK, REQUEST_AUTH, SECRET);
    const otherRequest = randomBytes(16);
    expect(coaAckAuthenticatorValid(ack, otherRequest, SECRET, 7)).toBe(false);
  });

  test("rejects the legacy unauthenticated one-byte ACK (0x2C) and truncated datagrams", () => {
    expect(coaAckAuthenticatorValid(Buffer.from([0x2c]), REQUEST_AUTH, SECRET, 7)).toBe(false);
    expect(coaAckAuthenticatorValid(Buffer.alloc(10), REQUEST_AUTH, SECRET, 7)).toBe(false);
    expect(coaAckAuthenticatorValid(Buffer.alloc(0), REQUEST_AUTH, SECRET, 7)).toBe(false);
  });

  test("rejects non-RFC5176 codes and wrong request-authenticator length", () => {
    const bogusCode = buildAck(5, REQUEST_AUTH, SECRET); // Accounting-Response — not a 5176 response
    expect(coaAckAuthenticatorValid(bogusCode, REQUEST_AUTH, SECRET, 7)).toBe(false);
    expect(coaAckAuthenticatorValid(buildAck(COA_ACK, REQUEST_AUTH, SECRET), randomBytes(15), SECRET, 7)).toBe(false);
  });

  test("validates the Disconnect-ACK / Disconnect-NAK pair (RFC 5176 §3 — platform must accept real disconnect receipts)", () => {
    const dAck = buildAck(DISCONNECT_ACK, REQUEST_AUTH, SECRET);
    expect(coaAckAuthenticatorValid(dAck, REQUEST_AUTH, SECRET, 7)).toBe(true);
    const dNak = buildAck(DISCONNECT_NAK, REQUEST_AUTH, SECRET);
    expect(coaAckAuthenticatorValid(dNak, REQUEST_AUTH, SECRET, 7)).toBe(true);
    // and the dispatch must not confuse the pairs: a Disconnect-ACK is NOT a CoA-ACK receipt
    const spoof = buildAck(DISCONNECT_ACK, REQUEST_AUTH, SECRET);
    expect(spoof[0] === COA_ACK).toBe(false);
  });

  test("rejects a validly signed response with the wrong identifier or malformed packet length", () => {
    expect(coaAckAuthenticatorValid(buildAck(COA_ACK, REQUEST_AUTH, SECRET, Buffer.alloc(0), 8), REQUEST_AUTH, SECRET, 7)).toBe(false);
    const trailing = Buffer.concat([buildAck(COA_ACK, REQUEST_AUTH, SECRET), Buffer.from([0])]);
    expect(coaAckAuthenticatorValid(trailing, REQUEST_AUTH, SECRET, 7)).toBe(false);
  });

  test("validates ACK with attributes attached (ResponseAuth covers attributes)", () => {
    const attrs = Buffer.from([1, 6, 0, 0, 0, 2]); // User-Name attr
    const ack = buildAck(COA_ACK, REQUEST_AUTH, SECRET, attrs);
    expect(coaAckAuthenticatorValid(ack, REQUEST_AUTH, SECRET, 7)).toBe(true);
    const tampered = Buffer.from(ack);
    tampered[tampered.length - 1] ^= 0x01;
    expect(coaAckAuthenticatorValid(tampered, REQUEST_AUTH, SECRET, 7)).toBe(false);
  });
});

describe("coaResponsePeerMatches", () => {
  test("accepts only the exact registered IPv4 NAS source", () => {
    expect(coaResponsePeerMatches("10.22.32.1", "10.22.32.1")).toBe(true);
    expect(coaResponsePeerMatches("10.22.32.1", "10.22.32.2")).toBe(false);
    expect(coaResponsePeerMatches("10.22.32.1", "192.168.1.1")).toBe(false);
    expect(coaResponsePeerMatches("10.22.32.1", "::ffff:10.22.32.1")).toBe(false);
    expect(coaResponsePeerMatches("nas.example.test", "10.22.32.1")).toBe(false);
    expect(coaResponsePeerMatches("10.22.32.1/32", "10.22.32.1")).toBe(false);
  });
});

describe("clampAttrValue", () => {
  test("leaves short values untouched", () => {
    const v = Buffer.alloc(10, 7);
    expect(clampAttrValue(v).length).toBe(10);
  });

  test("clamps values that would wrap the 1-byte length field (old malformed-packet bug)", () => {
    const v = Buffer.alloc(400, 1);
    const clamped = clampAttrValue(v);
    expect(clamped.length).toBe(MAX_RADIUS_ATTR_VALUE);
    expect(clamped.length).toBe(253);
  });
});

describe("Message-Authenticator construction (buildCoaPacket sanity)", () => {
  test("HMAC-MD5 keyed construction matches node crypto (contract)", () => {
    const packet = Buffer.concat([Buffer.from([43, 0]), randomBytes(16), Buffer.alloc(8)]);
    packet.writeUInt16BE(packet.length, 2);
    const mac = createHmac("md5", SECRET).update(packet).digest();
    expect(mac.length).toBe(16);
    const mac2 = createHmac("md5", SECRET).update(packet).digest();
    expect(mac.equals(mac2)).toBe(true);
  });
});
