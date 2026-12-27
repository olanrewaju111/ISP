// POST /api/ads/upload — staff-only creative image upload (permission: advertising.write).
//
// The creative rule is "uploaded, not external": ad images must be PLATFORM-
// HOSTED files, never third-party URLs. Two reasons: (1) serving honesty —
// an external <img> lets the advertiser's CDN track every walk-in visitor and
// adds a third-party dependency to the public portal; (2) integrity — a
// platform-hosted path (/uploads/ads/<file>) is written by this endpoint with
// a fixed name shape, so the URL guards in ad-serving/advertising can treat
// it as same-origin-by-construction.
//
// Validation: PNG / JPEG / WebP only, magic bytes sniffed (the declared
// content type is never trusted alone), 2 MB cap, filename server-generated
// (client-supplied names never touch the filesystem). Files land in
// public/uploads/ads/ and are returned as their same-origin serving path.
import { NextRequest } from "next/server";
import { mkdir, unlink, writeFile } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { handle, ok, ApiError, requirePermission } from "@/lib/api";
import { enforceRateLimitStrict } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import sharp, { type Metadata } from "sharp";
import { deleteAdCreative, isSeaweedFsStorageEnabled, putAdCreative } from "@/lib/seaweedfs-s3";
import { logEvent } from "@/lib/observability";
import { readRequestBodyBounded } from "@/lib/bounded-request-body";

const MAX_BYTES = 2 * 1024 * 1024; // 2 MB — plenty for a 1200x675 banner at WebP quality
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_REQUEST_BODY_BYTES = MAX_BYTES + MAX_MULTIPART_OVERHEAD_BYTES;

function sniffedImageKind(buf: Buffer): "png" | "jpg" | "webp" | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  const riff = buf.subarray(0, 4).toString("ascii") === "RIFF";
  const webp = buf.subarray(8, 12).toString("ascii") === "WEBP";
  if (riff && webp) return "webp";
  return null;
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "advertising.write");
    await enforceRateLimitStrict(`ad-upload:${user.userId}`, 20, 10 * 60_000);
    // Bound the complete multipart stream before invoking formData(), which
    // otherwise buffers the entire request before file.size can be checked.
    let boundedBody: Uint8Array;
    try {
      boundedBody = await readRequestBodyBounded(req, MAX_REQUEST_BODY_BYTES);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new ApiError("VALIDATION", "Multipart upload must be 2 MB or smaller, including form overhead", 413);
      }
      throw error;
    }
    // Construct an ArrayBuffer-backed body: newer TypeScript DOM typings
    // distinguish Uint8Array<ArrayBufferLike> from the BodyInit ArrayBuffer.
    const requestBody = new ArrayBuffer(boundedBody.byteLength);
    new Uint8Array(requestBody).set(boundedBody);
    const boundedRequest = new Request(req.url, { method: "POST", headers: req.headers, body: requestBody });
    const form = await boundedRequest.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new ApiError("VALIDATION", "Attach the banner image in the 'file' field of a multipart form", 400);
    }
    if (file.size > MAX_BYTES) {
      throw new ApiError("VALIDATION", "Banner must be 2 MB or smaller", 400);
    }
    const input = Buffer.from(await file.arrayBuffer());
    const kind = sniffedImageKind(input);
    if (!kind) {
      throw new ApiError("VALIDATION", "Only PNG, JPEG or WebP images are accepted — the file's magic bytes must match an image", 400);
    }

    // Decode and re-encode rather than trusting file signatures. This strips
    // EXIF/metadata, rejects malformed/polyglot inputs and caps decoded pixels
    // to protect the portal/browser from decompression bombs.
    let output: Buffer;
    let outputMetadata: Metadata;
    try {
      const image = sharp(input, { limitInputPixels: 16_000_000, failOn: "error" });
      const metadata = await image.metadata();
      if ((metadata.pages ?? 1) > 1) {
        throw new Error("animated images are not supported; upload a static banner");
      }
      if (!metadata.width || !metadata.height || metadata.width > 4096 || metadata.height > 4096
        || metadata.width * metadata.height > 16_000_000) {
        throw new Error("image dimensions exceed the 4096px / 16MP limit");
      }
      output = await image.rotate().webp({ quality: 82, effort: 4 }).toBuffer();
      outputMetadata = await sharp(output).metadata();
    } catch (error) {
      throw new ApiError("VALIDATION", error instanceof Error && error.message.includes("dimensions")
        ? error.message
        : "The uploaded file is not a valid, decodable PNG, JPEG or WebP image", 400);
    }
    if (output.length > MAX_BYTES) {
      throw new ApiError("VALIDATION", "Optimised banner is still larger than 2 MB — resize or compress the image and try again", 400);
    }
    const name = `ad-${randomUUID().replace(/-/g, "").slice(0, 16)}.webp`;
    const useSeaweedFs = isSeaweedFsStorageEnabled();
    let absolutePath: string | null = null;
    let url: string;
    if (useSeaweedFs) {
      await putAdCreative(name, output);
      url = `/api/ads/creative/${name}`;
    } else {
      const dir = path.join(process.cwd(), "public", "uploads", "ads");
      await mkdir(dir, { recursive: true });
      absolutePath = path.join(dir, name);
      await writeFile(absolutePath, output, { flag: "wx", mode: 0o640 });
      url = `/uploads/ads/${name}`;
    }
    try {
      await audit({
        actor: user,
        action: "AD_CREATIVE_UPLOAD",
        entityType: "AdCreative",
        entityId: name,
        after: { url, bytes: output.length, contentType: "image/webp", width: outputMetadata.width, height: outputMetadata.height },
      });
    } catch (error) {
      // Compensate for the filesystem write if the audit insert fails.
      if (useSeaweedFs) {
        await deleteAdCreative(name).catch(() => {
          logEvent("error", "storage", "ad_creative.compensation_delete_failed", { objectName: name });
        });
      } else if (absolutePath) {
        await unlink(absolutePath).catch(() => undefined);
      }
      throw error;
    }
    const response = ok({
      message: "Banner uploaded and optimized successfully.",
      url,
      bytes: output.length,
      contentType: "image/webp",
      width: outputMetadata.width,
      height: outputMetadata.height,
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
}
