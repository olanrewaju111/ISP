import { describe, expect, test } from "bun:test";
import { platformCreativeUrlOrNull } from "../../../src/lib/ad-serving";

describe("platform-hosted advertising creative images", () => {
  test("accepts only generated same-origin upload paths", () => {
    expect(platformCreativeUrlOrNull("/uploads/ads/ad-0123456789abcdef.webp"))
      .toBe("/uploads/ads/ad-0123456789abcdef.webp");
    expect(platformCreativeUrlOrNull("/uploads/ads/ad-sample.png"))
      .toBe("/uploads/ads/ad-sample.png");
  });

  test("suppresses legacy external images and non-upload paths", () => {
    expect(platformCreativeUrlOrNull("https://cdn.example.com/banner.png")).toBeNull();
    expect(platformCreativeUrlOrNull("http://127.0.0.1/internal.png")).toBeNull();
    expect(platformCreativeUrlOrNull("javascript:alert(1)")).toBeNull();
    expect(platformCreativeUrlOrNull("/images/banner.png")).toBeNull();
    expect(platformCreativeUrlOrNull("/uploads/ads/ad-banner.svg")).toBeNull();
    expect(platformCreativeUrlOrNull("/uploads/ads/ad-banner.webp?track=1")).toBeNull();
    expect(platformCreativeUrlOrNull(null)).toBeNull();
  });
});
