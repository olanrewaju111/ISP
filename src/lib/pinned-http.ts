import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPrivateIpv4 } from "@/lib/url-guard";

/**
 * HTTP request to an operator-configured public URL with the DNS result pinned
 * to the socket. This closes the validate-then-resolve DNS rebinding window.
 * Redirects are deliberately not followed; callers must validate any new URL.
 */
export async function fetchPinnedPublicHttp(raw: string, init: RequestInit = {}, approvedNasIp?: string): Promise<Response> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Target must be an absolute URL");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("Target must be an http(s) URL without embedded credentials");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family === 6) throw new Error("IPv6 adapter targets are not supported by the pinned IPv4 transport");
  if (approvedNasIp !== undefined) {
    if (isIP(approvedNasIp) !== 4 || family !== 4 || host !== approvedNasIp) {
      throw new Error("NAS API target must be the exact registered IPv4 address; DNS names and alternate addresses are forbidden");
    }
  }
  // One deadline covers DNS resolution, connect, and response streaming.
  const timeoutSignal = AbortSignal.timeout(8000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Target request aborted");
  let addresses: { address: string; family: number }[];
  if (family) {
    addresses = [{ address: host, family }];
  } else {
    let onDnsAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onDnsAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Target DNS lookup aborted"));
      signal.addEventListener("abort", onDnsAbort, { once: true });
      if (signal.aborted) onDnsAbort();
    });
    try {
      addresses = await Promise.race([lookup(host, { all: true, verbatim: true }), aborted]);
    } finally {
      if (onDnsAbort) signal.removeEventListener("abort", onDnsAbort);
    }
  }
  const ipv4Addresses = addresses.filter((address) => address.family === 4);
  if (!ipv4Addresses.length) throw new Error("Target host has no IPv4 address supported by the pinned transport");
  // The local RouterOS simulator is bound to loopback. Permit that exact
  // literal only with an explicit test-harness opt-in and never in production;
  // do not extend this exception to DNS names, other loopback addresses,
  // RFC1918 ranges or link-local targets.
  const developmentLoopback = process.env.NODE_ENV !== "production" &&
    process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS === "1" && family === 4 && host === "127.0.0.1";
  if (approvedNasIp === undefined && !developmentLoopback && ipv4Addresses.some((address) => isPrivateIpv4(address.address))) {
    throw new Error("Target host resolved to a non-public IPv4 address");
  }
  if (approvedNasIp !== undefined && ipv4Addresses.some((address) => address.address !== approvedNasIp)) {
    throw new Error("Pinned NAS socket address does not match the registered NAS address");
  }

  // Ignore AAAA answers because the actual socket is explicitly pinned to a
  // checked A record; an untrusted IPv6 answer can never influence routing.
  const selected = ipv4Addresses[0];
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  const method = init.method ?? "GET";
  const body = init.body;
  if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) {
    throw new Error("Pinned HTTP only supports string or byte request bodies");
  }
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let req: ReturnType<typeof httpRequest> | undefined;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (response: Response) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };
    const onAbort = () => {
      const reason = signal?.reason;
      req?.destroy(reason instanceof Error ? reason : new Error("Target request aborted"));
    };

    const client = request(url, {
      method,
      headers,
      // Keep the original hostname for Host and TLS SNI while pinning DNS to
      // the address that passed the public-range checks above.
      lookup: (_hostname, options, callback) => {
        if (typeof options === "object" && options.all) {
          callback(null, [{ address: selected.address, family: selected.family }]);
        } else {
          callback(null, selected.address, selected.family);
        }
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer | string) => {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += part.length;
        if (size > 1024 * 1024) {
          req?.destroy(new Error("Target response exceeded 1 MiB"));
          return;
        }
        chunks.push(part);
      });
      res.on("end", () => {
        const status = res.statusCode ?? 502;
        // Fetch Response forbids bodies for these status codes, including an
        // empty Buffer. RouterOS DELETE commonly returns 204 No Content.
        const noBody = status === 204 || status === 205 || status === 304;
        try {
          succeed(new Response(noBody ? null : Buffer.concat(chunks), {
            status,
            statusText: res.statusMessage,
            headers: res.headers as HeadersInit,
          }));
        } catch (error) {
          fail(error instanceof Error ? error : new Error("Unable to construct target response"));
        }
      });
      res.on("error", fail);
      res.on("aborted", () => fail(new Error("Target response was aborted before completion")));
    });

    req = client;
    const timeoutMs = 8000;
    // The combined AbortSignal above is the total deadline; setTimeout also
    // protects against a socket that becomes inactive before that deadline.
    client.setTimeout(timeoutMs, () => client.destroy(new Error("Target request timed out")));
    client.on("error", fail);

    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    if (body !== undefined && body !== null) client.write(body);
    client.end();
  });
}


/**
 * RouterOS management transport. Unlike general URL fetches, private addresses
 * are permitted only when the URL host is the exact IPv4 literal registered on
 * that NAS row. No DNS lookup, redirects or host aliases are accepted. TLS
 * certificate verification remains enabled; install a certificate trusted by
 * the app host (with the NAS IP in its SAN) rather than disabling verification.
 */
export async function fetchPinnedNasHttp(raw: string, registeredNasIp: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(raw);
  const loopbackTest = process.env.NODE_ENV !== "production" &&
    process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS === "1" &&
    url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    registeredNasIp === "127.0.0.1";
  if (url.protocol !== "https:" && !loopbackTest) {
    throw new Error("NAS management must use HTTPS; HTTP is allowed only for the explicit loopback simulator");
  }
  // The simulator uses a standard local HTTP server. Native fetch is permitted
  // only for this exact 127.0.0.1 test target; all real NAS traffic uses the
  // explicit pinned socket transport below.
  if (loopbackTest) return fetch(raw, { ...init, redirect: "manual" });
  return fetchPinnedPublicHttp(raw, { ...init, redirect: "manual" }, registeredNasIp);
}
