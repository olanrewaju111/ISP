import { NextRequest, NextResponse } from "next/server";
import { getAdCreative, headAdCreative } from "@/lib/seaweedfs-s3";
import { logEvent } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GENERATED_KEY = /^ad-[a-f0-9]{16}\.webp$/i;

type RouteContext = { params: Promise<{ filename: string }> };

export async function GET(_req: NextRequest, context: RouteContext) {
  const { filename } = await context.params;
  if (!GENERATED_KEY.test(filename)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  try {
    const bytes = await getAdCreative(filename);
    if (!bytes) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const responseBody = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(responseBody).set(bytes);
    return new NextResponse(responseBody, {
      status: 200,
      headers: {
        "Content-Type": "image/webp",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    logEvent("error", "storage", "ad_creative.serve_failed", { objectName: filename });
    return NextResponse.json({ error: "Creative storage temporarily unavailable" }, { status: 503 });
  }
}

export async function HEAD(_req: NextRequest, context: RouteContext) {
  const { filename } = await context.params;
  if (!GENERATED_KEY.test(filename)) return new NextResponse(null, { status: 404 });
  try {
    return new NextResponse(null, { status: await headAdCreative(filename) ? 200 : 404 });
  } catch {
    logEvent("error", "storage", "ad_creative.head_failed", { objectName: filename });
    return new NextResponse(null, { status: 503 });
  }
}
