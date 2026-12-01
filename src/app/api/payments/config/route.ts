// GET /api/payments/config — provider configuration status for the finance console.
// Returns booleans/modes only; secret values never leave the server.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { listProviders } from "@/lib/payments";

// Per-provider public webhook endpoints — configure these URLs (or the platform
// origin HFX_PUBLIC_BASE_URL, which OPay's adapter derives them from) in each
// provider's merchant dashboard.
export const PAYMENT_WEBHOOK_PATHS: Record<string, string> = {
  FLUTTERWAVE: "/api/payments/flutterwave/webhook",
  OPAY: "/api/payments/opay/webhook",
};

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "finance.read");
    return ok({
      providers: listProviders(),
      webhookPath: PAYMENT_WEBHOOK_PATHS.FLUTTERWAVE,
      webhookPaths: PAYMENT_WEBHOOK_PATHS,
    });
  });
}
