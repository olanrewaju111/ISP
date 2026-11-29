// POST /api/payments/confirm — console simulated-provider callback (FR-PAY-002/003)
// Kept for the simulated providers: finance staff trigger the trusted confirmation the
// provider webhook would normally deliver. Real Flutterwave money NEVER settles through
// this path — that goes through /api/payments/flutterwave/webhook after signature and
// server-to-server verification. Idempotent: duplicate callbacks create exactly one credit.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { settlePayment } from "@/lib/payments/settle";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.confirm");
    const body = await req.json();
    const reference = String(body.reference ?? "");
    const outcome = body.outcome === "FAILED" ? "FAILED" : body.outcome === "EXPIRED" ? "EXPIRED" : "SUCCESSFUL";
    if (!reference) throw new ApiError("VALIDATION", "reference is required");

    const payment = await db.payment.findUnique({ where: { reference } });
    if (!payment) throw new ApiError("NOT_FOUND", "Payment not found", 404);
    // FR-PAY-003 guard: ANY real-Flutterwave payment settles only via the verified
    // webhook — staff buttons cannot forge success, including payments whose
    // checkout initiation failed (checkoutUrl null) or that the provider declined.
    // (Adversarial sweep: the old checkoutUrl-only check let a FAILED/INITIATED
    // FLW payment through to a CONSOLE_SIMULATION settlement.)
    if (payment.provider === "FLUTTERWAVE") {
      throw new ApiError(
        "WEBHOOK_ONLY",
        "Real Flutterwave payments settle only via the verified provider webhook (FR-PAY-003). Console confirmation is disabled.",
        409,
      );
    }

    const result = await settlePayment({
      reference,
      outcome,
      source: "CONSOLE_SIMULATION",
      failureReason: outcome === "FAILED" ? "Declined by provider (simulated)" : outcome === "EXPIRED" ? "Payment window elapsed" : undefined,
      actor: user,
    });
    return ok({
      payment: { reference: result.reference, status: result.status, walletBalanceNaira: result.balanceAfter ? result.balanceAfter / 100 : null },
      deduplicated: result.deduplicated,
      simulated: payment.provider !== "FLUTTERWAVE",
    });
  });
}
