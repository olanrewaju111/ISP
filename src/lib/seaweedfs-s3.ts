import { createHash, createHmac } from "node:crypto";

const GENERATED_KEY = /^ad-[a-f0-9]{16}\.webp$/i;
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const MAX_CREATIVE_BYTES = 2 * 1024 * 1024;

type S3Config = {
  endpoint: URL;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
};

function config(): S3Config {
  const endpointRaw = process.env.SEAWEEDFS_S3_ENDPOINT ?? "";
  const bucket = process.env.SEAWEEDFS_S3_BUCKET ?? "";
  const accessKey = process.env.SEAWEEDFS_S3_ACCESS_KEY ?? "";
  const secretKey = process.env.SEAWEEDFS_S3_SECRET_KEY ?? "";
  const region = process.env.SEAWEEDFS_S3_REGION || "us-east-1";

  if (!endpointRaw || !bucket || !accessKey || !secretKey) {
    throw new Error("SeaweedFS object storage is not fully configured");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    throw new Error("SeaweedFS S3 endpoint is invalid");
  }
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("SeaweedFS S3 endpoint must be a plain HTTP(S) origin/path without credentials, query or fragment");
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error("SeaweedFS S3 bucket name is invalid");
  }
  return { endpoint, bucket, accessKey, secretKey, region };
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function signingKey(secret: string, date: string, region: string): Buffer {
  const dateKey = hmac(`AWS4${secret}`, date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, "s3");
  return hmac(serviceKey, "aws4_request");
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function objectUrl(cfg: S3Config, key: string): URL {
  if (!GENERATED_KEY.test(key)) throw new Error("Invalid advertising creative object key");
  const url = new URL(cfg.endpoint.toString());
  const prefix = url.pathname.replace(/\/$/, "");
  url.pathname = `${prefix}/${encodePathSegment(cfg.bucket)}/${encodePathSegment(key)}`;
  return url;
}

async function requestObject(
  method: "PUT" | "GET" | "HEAD" | "DELETE",
  key: string,
  body?: Uint8Array,
  contentType?: string,
): Promise<Response | null> {
  const cfg = config();
  const url = objectUrl(cfg, key);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const payloadHash = body ? sha256(body) : EMPTY_SHA256;
  const host = url.host;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    method,
    url.pathname,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${date}/${cfg.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256(canonicalRequest),
  ].join("\n");
  const signature = createHmac("sha256", signingKey(cfg.secretKey, date, cfg.region))
    .update(stringToSign)
    .digest("hex");
  const headers: Record<string, string> = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (contentType) headers["Content-Type"] = contentType;
  let requestBody: ArrayBuffer | undefined;
  if (method === "PUT" && body) {
    requestBody = new ArrayBuffer(body.byteLength);
    new Uint8Array(requestBody).set(body);
  }
  const response = await fetch(url, {
    method,
    headers,
    body: requestBody,
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
    // SigV4 binds the Authorization header to the original host/path. Never
    // follow a redirect with credentials or silently change the storage target.
    redirect: "error",
  });
  if ((method === "GET" || method === "HEAD") && response.status === 404) return null;
  if (!response.ok && !(method === "DELETE" && response.status === 404)) {
    // Surface only the protocol error code, never response bodies or credentials.
    const errorBody = await response.clone().text().catch(() => "");
    const errorCode = errorBody.match(/<Code>([A-Za-z0-9]+)<\/Code>/)?.[1];
    throw new Error(`SeaweedFS S3 ${method} failed with HTTP ${response.status}${errorCode ? ` (${errorCode})` : ""} for ${url.pathname}`);
  }
  return response;
}

export function isSeaweedFsStorageEnabled(): boolean {
  return (process.env.AD_CREATIVE_STORAGE_DRIVER ?? "local").toLowerCase() === "seaweedfs";
}

export async function putAdCreative(key: string, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength > MAX_CREATIVE_BYTES) {
    throw new Error("SeaweedFS creative exceeds the supported 2 MiB size limit");
  }
  const response = await requestObject("PUT", key, bytes, "image/webp");
  if (!response) throw new Error("SeaweedFS did not confirm the creative upload");
}

export async function getAdCreative(key: string): Promise<Uint8Array | null> {
  const response = await requestObject("GET", key);
  if (!response) return null;

  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_CREATIVE_BYTES) {
    await response.body?.cancel();
    throw new Error("SeaweedFS creative exceeds the supported size limit");
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_CREATIVE_BYTES) throw new Error("SeaweedFS creative exceeds the supported size limit");
    return bytes;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_CREATIVE_BYTES) {
      await reader.cancel();
      throw new Error("SeaweedFS creative exceeds the supported size limit");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function headAdCreative(key: string): Promise<boolean> {
  const response = await requestObject("HEAD", key);
  if (!response) return false;
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_CREATIVE_BYTES) {
    throw new Error("SeaweedFS creative exceeds the supported size limit");
  }
  return true;
}

export async function deleteAdCreative(key: string): Promise<void> {
  await requestObject("DELETE", key);
}
