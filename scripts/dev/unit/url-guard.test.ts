// Unit tests — shared SSRF URL guard (src/lib/url-guard.ts).
// Covers the adversarial-sweep fix: IPv4-mapped IPv6 literals and DNS names
// must be judged by the addresses they actually point to, not by hostname strings.
import { describe, expect, test } from "bun:test";
import { checkPublicHttpUrl, isPrivateIpv4, isPrivateIpv6 } from "../../../src/lib/url-guard";

describe("isPrivateIpv4", () => {
  test("flags loopback, RFC1918, link-local, CGNAT, metadata and multicast", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.7", "0.0.0.0", "224.0.0.1", "255.255.255.255"]) {
      expect(isPrivateIpv4(ip)).toBe(true);
    }
  });

  test("allows public addresses (8.8.8.8, 105.112.0.1 - Nigerian carrier range)", () => {
    for (const ip of ["8.8.8.8", "105.112.0.1", "1.1.1.1", "172.32.0.1"]) {
      expect(isPrivateIpv4(ip)).toBe(false);
    }
  });

  test("fails closed on unparseable input", () => {
    expect(isPrivateIpv4("not-an-ip")).toBe(true);
    expect(isPrivateIpv4("999.999.999.999")).toBe(true);
    expect(isPrivateIpv4("1.2.3")).toBe(true);
  });
});

describe("isPrivateIpv6", () => {
  test("flags loopback, link-local, ULA, multicast", () => {
    for (const ip of ["::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1"]) {
      expect(isPrivateIpv6(ip)).toBe(true);
    }
  });

  test("flags IPv4-mapped loopback/metadata in both dotted and hex forms (the bypass)", () => {
    expect(isPrivateIpv6("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIpv6("::ffff:169.254.169.254")).toBe(true);
    expect(isPrivateIpv6("::ffff:a9fe:a9fe")).toBe(true); // hex form of 169.254.169.254
    expect(isPrivateIpv6("::127.0.0.1")).toBe(true); // IPv4-compatible form
  });

  test("allows mapped public IPv4 and global IPv6", () => {
    expect(isPrivateIpv6("::ffff:8.8.8.8")).toBe(false);
    expect(isPrivateIpv6("2606:4700:4700::1111")).toBe(false);
  });
});

describe("checkPublicHttpUrl", () => {
  test("rejects non-http schemes", async () => {
    expect((await checkPublicHttpUrl("javascript:alert(1)")).allowed).toBe(false);
    expect((await checkPublicHttpUrl("file:///etc/passwd")).allowed).toBe(false);
    expect((await checkPublicHttpUrl("ftp://example.com")).allowed).toBe(false);
    expect((await checkPublicHttpUrl("not a url")).allowed).toBe(false);
  });

  test("rejects literal private targets incl. the IPv4-mapped IPv6 bypass", async () => {
    for (const url of [
      "http://127.0.0.1/rest/system/resource",
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1/",
      "http://192.168.1.1/",
      "http://[::1]/",
      "http://[::ffff:169.254.169.254]/rest/system/resource", // the old bypass
      "http://0.0.0.0/",
    ]) {
      expect((await checkPublicHttpUrl(url)).allowed).toBe(false);
    }
  });

  test("rejects embedded credentials even when the destination host is public", async () => {
    expect((await checkPublicHttpUrl("https://user:password@example.com/landing")).allowed).toBe(false);
    expect((await checkPublicHttpUrl("https://user@example.com/landing")).allowed).toBe(false);
  });

  test("accepts a public literal IP target", async () => {
    expect((await checkPublicHttpUrl("http://8.8.8.8/rest/system/resource")).allowed).toBe(true);
  });

  test("rejects a DNS name that resolves to a private address (DNS-judged-by-destination)", async () => {
    // localhost resolves to 127.0.0.1 — judged by where it points, not by string match
    const v = await checkPublicHttpUrl("http://localhost/rest");
    expect(v.allowed).toBe(false);
  });

  test("rejects single-label / unresolvable hosts and requires a DNS dot", async () => {
    expect((await checkPublicHttpUrl("http://intranet/rest")).allowed).toBe(false);
  });
});
