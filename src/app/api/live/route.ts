import { NextResponse } from "next/server";

/** Process liveness only: deliberately does not touch the database or Redis. */
export async function GET() {
  return NextResponse.json(
    { status: "alive" },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
