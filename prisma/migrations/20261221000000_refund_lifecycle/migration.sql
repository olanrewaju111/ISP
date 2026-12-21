-- myWorldConnect persistent refund lifecycle.
-- Amounts are integer kobo.
-- Provider acceptance is not proof of refund settlement.
-- RefundEvent is append-only.

ALTER TABLE "Payment"
ADD COLUMN "refundedAmount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Payment"
ADD COLUMN "refundReservedAmount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Payment"
ADD COLUMN "capturedAmount" INTEGER;

ALTER TABLE "Payment"
ADD CONSTRAINT "Payment_capturedAmount_check"
CHECK ("capturedAmount" IS NULL OR "capturedAmount" > 0);

ALTER TABLE "Payment"
ADD CONSTRAINT "Payment_refund_totals_check"
CHECK (
    "refundedAmount" >= 0
    AND "refundReservedAmount" >= 0
    AND "refundedAmount" + "refundReservedAmount"
        <= COALESCE("capturedAmount", "amount")
);
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "destination" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "provider" TEXT NOT NULL,
    "providerRef" TEXT,
    "reason" TEXT NOT NULL,
    "requestedBy" TEXT,
    "failureReason" TEXT,
    "manualReference" TEXT,
    "reconciliationNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "reconciledAt" TIMESTAMP(3),

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Refund_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "Refund_destination_check"
      CHECK ("destination" IN ('WALLET', 'ORIGINAL_METHOD')),
    CONSTRAINT "Refund_status_check"
      CHECK ("status" IN (
        'PENDING', 'SUBMITTED', 'UNKNOWN', 'MANUAL_REVIEW',
        'CONFIRMED', 'FAILED', 'CANCELLED'
      )),
    CONSTRAINT "Refund_paymentId_fkey"
      FOREIGN KEY ("paymentId") REFERENCES "Payment"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "Refund_reference_key" ON "Refund"("reference");
CREATE UNIQUE INDEX "Refund_idempotencyKey_key" ON "Refund"("idempotencyKey");
CREATE INDEX "Refund_paymentId_status_idx" ON "Refund"("paymentId", "status");
CREATE INDEX "Refund_status_createdAt_idx" ON "Refund"("status", "createdAt");
CREATE INDEX "Refund_provider_providerRef_idx" ON "Refund"("provider", "providerRef");

CREATE TABLE "RefundEvent" (
    "id" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "actorId" TEXT,
    "source" TEXT NOT NULL,
    "detail" TEXT,
    "providerRef" TEXT,
    "correlationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RefundEvent_refundId_fkey"
      FOREIGN KEY ("refundId") REFERENCES "Refund"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "RefundEvent_refundId_createdAt_idx"
ON "RefundEvent"("refundId", "createdAt");

CREATE INDEX "RefundEvent_eventType_createdAt_idx"
ON "RefundEvent"("eventType", "createdAt");

CREATE FUNCTION "prevent_refund_event_mutation"()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'RefundEvent records are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "RefundEvent_no_update"
BEFORE UPDATE ON "RefundEvent"
FOR EACH ROW EXECUTE FUNCTION "prevent_refund_event_mutation"();

CREATE TRIGGER "RefundEvent_no_delete"
BEFORE DELETE ON "RefundEvent"
FOR EACH ROW EXECUTE FUNCTION "prevent_refund_event_mutation"();
