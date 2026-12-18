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
import { mkdir, writeFile } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { handle, ok, ApiError, requirePermission } from "@/lib/api";

const MAX_BYTES = 2 * 1024 * 1024; // 2 MB — plenty for a 1200x675 banner at WebP quality

function sniffedImageKind(buf: Buffer): "png" | "jpg" | "webp" | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  const riff = buf.subarray(0, 4).toString("ascii") === "RIFF";
  const webp = buf.subarray(8, 12).toString("ascii") === "WEBP";
  if (riff && webp) return "webp";
  return null;
}

const EXT: Record<string, string> = { png: "png", jpg: "jpg", webp: "webp" };

export async function POST(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "advertising.write");
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new ApiError("VALIDATION", "Attach the banner image in the 'file' field of a multipart form", 400);
    }
    if (file.size > MAX_BYTES) {
      throw new ApiError("VALIDATION", "Banner must be 2 MB or smaller", 400);
    }
    const buf = Buffer.from(await file.arrayBuffer());
    const kind = sniffedImageKind(buf);
    if (!kind) {
      throw new ApiError("VALIDATION", "Only PNG, JPEG or WebP images are accepted — the file's magic bytes must match an image", 400);
    }
    const name = `ad-${randomUUID().replace(/-/g, "").slice(0, 16)}.${EXT[kind]}`;
    const dir = path.join(process.cwd(), "public", "uploads", "ads");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, name), buf);
    return ok({
      url: `/uploads/ads/${name}`,
      bytes: buf.length,
      contentType: `image/${kind === "jpg" ? "jpeg" : kind}`,
    });
  });
}
