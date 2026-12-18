// Behaviour check for the creativeImageUrl write-guard fix (advertising route).
// Replicates guardCreativeImageUrl + checkPublicHttpUrl host rules faithfully
// and prints the verdict for each input class.
import { lookup } from "node:dns/promises";

const BLOCKED_V4_CIDRS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
];

function v4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}
function inCidr(n, base, bits) {
  const b = v4ToInt(base);
  if (b === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (n & mask) === (b & mask);
}
function isPrivateIpv4(ip) {
  const n = v4ToInt(ip);
  if (n === null) return true;
  return BLOCKED_V4_CIDRS.some(([base, bits]) => inCidr(n, base, bits));
}

async function checkPublicHttpUrl(raw) {
  let url;
  try { url = new URL(raw.trim()); } catch { return { allowed: false, reason: "URL must be absolute" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { allowed: false, reason: "URL must use http or https" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!host) return { allowed: false, reason: "URL host is empty" };
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isPrivateIpv4(host)) return { allowed: false, reason: "private/loopback" };
  if (host.includes(":")) return { allowed: false, reason: "private/loopback (v6 fast path)" };
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (!host.includes(".")) return { allowed: false, reason: "URL host must be a DNS name or public IP" };
    let addrs;
    try { addrs = await lookup(host, { all: true, verbatim: true }); } catch { return { allowed: false, reason: "URL host does not resolve" }; }
    if (addrs.length === 0) return { allowed: false, reason: "URL host does not resolve" };
    for (const a of addrs) if (a.family === 4 && isPrivateIpv4(a.address)) return { allowed: false, reason: "resolves private" };
  }
  return { allowed: true };
}

async function guardCreativeImageUrl(raw, field = "creativeImageUrl") {
  const trimmed = raw.trim();
  if (/^\/uploads\/ads\/[A-Za-z0-9._-]+$/.test(trimmed)) return { accepted: trimmed };
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let u;
  try { u = new URL(candidate); } catch { return { rejected: `${field} must be a valid web address` }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { rejected: `${field} must be an http(s) URL` };
  const verdict = await checkPublicHttpUrl(candidate);
  if (!verdict.allowed) return { rejected: `${field} must be a public web address — ${verdict.reason ?? "rejected"}` };
  return { accepted: candidate };
}

async function guardPublicUrl(raw, field) {
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const verdict = await checkPublicHttpUrl(candidate);
  if (!verdict.allowed) return { rejected: `${field} must be a public web address — ${verdict.reason ?? "rejected"}` };
  return { accepted: candidate };
}

const CASES = [
  // [fn, input, expect]
  [guardCreativeImageUrl, "/uploads/ads/ad-a1b2c3d4e5f60718.png", "ACCEPT"],
  [guardCreativeImageUrl, " /uploads/ads/ad-a1b2c3d4e5f60718.webp ", "ACCEPT"],
  [guardCreativeImageUrl, "https://example.com/banner.png", "ACCEPT"],
  [guardCreativeImageUrl, "http://localhost:3000/uploads/ads/x.png", "REJECT"],
  [guardCreativeImageUrl, "ftp://cdn.example.com/x.png", "REJECT"],
  [guardCreativeImageUrl, "../../etc/passwd", "REJECT"],
  [guardPublicUrl, "https://example.com/plans", "ACCEPT"],
  [guardPublicUrl, "/uploads/ads/ad-a1b2c3d4e5f60718.png", "REJECT"], // targetUrl must stay external
];

let fail = 0;
for (const [fn, input, expect] of CASES) {
  const r = await fn(input, "creativeImageUrl");
  const verdict = r.accepted !== undefined ? "ACCEPT" : "REJECT";
  const okMark = verdict === expect ? "ok " : "FAIL";
  if (verdict !== expect) fail++;
  console.log(`${okMark} [${fn.name}] ${JSON.stringify(input)} -> ${verdict}: ${JSON.stringify(r.accepted ?? r.rejected)}`);
}
console.log(fail === 0 ? "\nALL CASES PASS" : `\n${fail} CASE(S) FAILED`);
process.exit(fail === 0 ? 0 : 1);
