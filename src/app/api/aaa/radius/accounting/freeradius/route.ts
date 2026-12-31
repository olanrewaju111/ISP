// FreeRADIUS-specific accounting adapter.
// rlm_rest treats HTTP 204 as successful accounting with no response-body
// attribute decoding. The general accounting API intentionally keeps its JSON
// result for application tests and operational clients. This adapter preserves
// the exact processing/authentication path but acknowledges successful events
// with an empty 204 response so metadata (ok, processed, correlationId, etc.)
// is never misinterpreted as RADIUS dictionary attributes.
import { NextRequest, NextResponse } from "next/server";
import { POST as processAccounting } from "../route";

export async function POST(req: NextRequest) {
  const response = await processAccounting(req);

  // Preserve failures (especially 503 retryable accounting contention) so
  // FreeRADIUS does not acknowledge an event that the platform did not commit.
  if (response.status < 200 || response.status >= 300) return response;

  const headers = new Headers(response.headers);
  headers.delete("content-type");
  headers.delete("content-length");
  headers.set("cache-control", "no-store");

  return new NextResponse(null, { status: 204, headers });
}
