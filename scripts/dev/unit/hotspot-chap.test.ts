import { describe, expect, test } from "bun:test";
import { routerOsChapResponse } from "../../../src/lib/hotspot-chap";

describe("RouterOS HTTP-CHAP response", () => {
  test("matches the RouterOS MD5 byte concatenation", () => {
    expect(routerOsChapResponse({
      password: "HFXV-1234-ABCD-5678",
      chapIdHex: "01",
      chapChallengeHex: "00112233445566778899aabbccddeeff",
    })).toBe("b72af05e5e661c913b69dddac792c305");
  });

  test("rejects malformed CHAP identifiers and challenges", () => {
    expect(() => routerOsChapResponse({
      password: "voucher",
      chapIdHex: "1",
      chapChallengeHex: "00112233445566778899aabbccddeeff",
    })).toThrow("Invalid RouterOS CHAP ID");
    expect(() => routerOsChapResponse({
      password: "voucher",
      chapIdHex: "01",
      chapChallengeHex: "0011",
    })).toThrow("Invalid RouterOS CHAP challenge");
  });

  test("rejects empty or overlong credentials", () => {
    expect(() => routerOsChapResponse({
      password: "",
      chapIdHex: "01",
      chapChallengeHex: "00112233445566778899aabbccddeeff",
    })).toThrow("Invalid RouterOS CHAP password");
  });
});
