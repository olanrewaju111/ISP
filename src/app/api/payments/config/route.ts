// GET /api/payments/config — provider configuration status for the finance console.
// Returns booleans/modes only; secret values never leave the server.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { listProviders } from "@/lib/payments";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "finance.read");
    return ok({
      providers: listProviders(),
      webhookPath: "/api/payments/flutterwave/webhook",
    });
  });
}
