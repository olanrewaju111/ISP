// GET/POST/PATCH /api/invoices — commercial documents (FR-WAL/FR-PAY).
// ISSUED → PAID (settled from the customer wallet with a full-or-nothing debit,
// or recorded as EXTERNAL) | VOID. Permission: finance.invoice.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError, money2dp } from "@/lib/api";
import { db } from "@/lib/db";
import { audit, auditInTx, newCorrelationId } from "@/lib/audit";
import { logEvent } from "@/lib/observability";
import { debitWalletInTx, WalletError, ledRef, notifyAccount } from "@/lib/wallet";
import { maxNumericSuffix } from "@/lib/sequence";

let invSeq: number | null = null;
async function nextInvoiceRef(): Promise<string> {
  if (invSeq === null) {
    // §43: prefix-scoped scan + maxNumericSuffix (string-desc findFirst has
    // the starvation failure mode; see src/lib/sequence.ts).
    const rows = await db.invoice.findMany({ where: { reference: { startsWith: "INV-" } }, select: { reference: true } });
    invSeq = maxNumericSuffix(rows, "INV-");
  }
  invSeq += 1;
  return `INV-${String(invSeq).padStart(6, "0")}`;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "finance.read");
    const url = new URL(req.url);
    const status = url.searchParams.get("status");
    const accountId = url.searchParams.get("accountId");
    const invoices = await db.invoice.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(accountId ? { customerAccountId: accountId } : {}),
      },
      orderBy: { issuedAt: "desc" },
      take: 200,
      include: { account: { include: { customer: { select: { name: true, code: true } } } } },
    });
    const agg = await db.invoice.groupBy({ by: ["status"], _count: true, _sum: { amount: true } });
    return ok({
      summary: Object.fromEntries(agg.map((a) => [a.status, { count: a._count, naira: (a._sum.amount ?? 0) / 100 }])),
      invoices: invoices.map((i) => ({
        id: i.id, reference: i.reference, amountNaira: i.amount / 100, status: i.status,
        customer: i.account.customer.name, customerCode: i.account.customer.code,
        accountNumber: i.account.accountNumber, customerAccountId: i.customerAccountId,
        subscriptionId: i.subscriptionId, description: i.description,
        issuedAt: i.issuedAt, dueAt: i.dueAt, paidAt: i.paidAt, settledBy: i.settledBy,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.invoice");
    const body = await req.json();
    const account = await db.customerAccount.findUnique({
      where: { id: String(body.customerAccountId ?? "") },
      include: { customer: { select: { name: true } } },
    });
    if (!account) throw new ApiError("NOT_FOUND", "Customer account not found", 404);
    const amount = money2dp(body.amountNaira);
    if (amount === null) {
      throw new ApiError(
        "VALIDATION",
        "Amount must be positive, have at most 2 decimal places, and fit the invoice storage limit",
      );
    }
    const invoice = await db.invoice.create({
      data: {
        reference: await nextInvoiceRef(),
        customerAccountId: account.id,
        subscriptionId: body.subscriptionId ? String(body.subscriptionId) : null,
        amount,
        description: body.description ? String(body.description) : null,
        dueAt: (() => {
          // Sweep round 3: garbage dueAt used to 500 in Prisma (Invalid Date).
          if (!body.dueAt) return new Date(Date.now() + 14 * 864e5);
          const d = new Date(String(body.dueAt));
          if (Number.isNaN(d.getTime())) throw new ApiError("VALIDATION", "dueAt must be a valid ISO date");
          return d;
        })(),
        createdBy: user.name,
      },
    });
    await audit({ actor: user, action: "INVOICE_ISSUE", entityType: "Invoice", entityId: invoice.id, after: { reference: invoice.reference, amountNaira: amount / 100, customer: account.customer.name } });
    await notifyAccount({
      customerAccountId: account.id,
      title: `Invoice ${invoice.reference} issued`,
      body: `An invoice of ₦${(amount / 100).toFixed(2)} has been issued to your account${body.description ? `: ${String(body.description)}` : ""}.`,
      template: "INVOICE_ISSUED", relatedType: "INVOICE", relatedId: invoice.id,
      dedupeKey: `INV-ISSUED-${invoice.id}`,
      channels: ["IN_APP", "EMAIL"],
    });
    return ok({ id: invoice.id, reference: invoice.reference }, 201);
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.invoice");
    const body = await req.json();

    const invoice = await db.invoice.findUnique({
      where: { id: String(body.invoiceId ?? "") },
      include: {
        account: {
          include: {
            wallet: true,
            customer: { select: { name: true } },
          },
        },
      },
    });

    if (!invoice) {
      throw new ApiError("NOT_FOUND", "Invoice not found", 404);
    }

    if (invoice.status !== "ISSUED") {
      throw new ApiError(
        "INVALID_STATUS",
        `Invoice is ${invoice.status} — only ISSUED invoices can be settled`,
      );
    }

    const action = String(body.action ?? "");

    if (action === "VOID") {
      await db.$transaction(async (tx) => {
        const claimed = await tx.invoice.updateMany({
          where: { id: invoice.id, status: "ISSUED" },
          data: { status: "VOID" },
        });

        if (claimed.count !== 1) {
          throw new ApiError(
            "INVALID_STATUS",
            "Invoice is no longer available for voiding",
          );
        }

        await auditInTx(tx, {
          actor: user,
          action: "INVOICE_VOID",
          entityType: "Invoice",
          entityId: invoice.id,
          before: { status: "ISSUED" },
          after: { status: "VOID" },
        });
      });

      return ok({ id: invoice.id, status: "VOID" });
    }

    if (action !== "MARK_PAID") {
      throw new ApiError("VALIDATION", "action must be MARK_PAID or VOID");
    }

    if (body.method === "WALLET") {
      if (!invoice.account.wallet) {
        throw new ApiError("NO_WALLET", "Customer account has no wallet");
      }

      try {
        const result = await db.$transaction(async (tx) => {
          // Claim the invoice first. A failed debit or audit rolls this back.
          const paidAt = new Date();

          const claimed = await tx.invoice.updateMany({
            where: { id: invoice.id, status: "ISSUED" },
            data: {
              status: "PAID",
              paidAt,
              settledBy: "WALLET",
              settlementRef: null,
            },
          });

          if (claimed.count !== 1) {
            throw new ApiError(
              "INVALID_STATUS",
              "Invoice has already been settled or changed",
            );
          }

          const ledger = await debitWalletInTx(tx, {
            walletId: invoice.account.wallet!.id,
            amount: invoice.amount,
            type: "PURCHASE",
            reference: `INV-${invoice.reference}`,
            note: `Invoice ${invoice.reference} settled from wallet`,
          });

          await tx.invoice.update({
            where: { id: invoice.id },
            data: { settlementRef: ledger.ledgerId },
          });

          // Audit the wallet movement and invoice settlement in the same
          // transaction as the balance, ledger and invoice updates.
          await auditInTx(tx, {
            actor: user,
            action: "WALLET_PURCHASE",
            entityType: "Wallet",
            entityId: invoice.account.wallet!.id,
            after: {
              amount: invoice.amount,
              type: "PURCHASE",
              reference: `INV-${invoice.reference}`,
              balanceAfter: ledger.balanceAfter,
              ledgerId: ledger.ledgerId,
            },
          });

          await auditInTx(tx, {
            actor: user,
            action: "INVOICE_SETTLE",
            entityType: "Invoice",
            entityId: invoice.id,
            before: { status: "ISSUED" },
            after: {
              status: "PAID",
              method: "WALLET",
              settlementRef: ledger.ledgerId,
              balanceAfter: ledger.balanceAfter,
            },
          });

          return {
            balanceAfter: ledger.balanceAfter,
            ledgerId: ledger.ledgerId,
          };
        });

        // Notifications are deliberately outside the financial transaction.
        try {
          await notifyAccount({
            customerAccountId: invoice.customerAccountId,
            title: `Invoice ${invoice.reference} paid`,
            body: `Your invoice of ₦${(invoice.amount / 100).toFixed(2)} was settled from your wallet. Thank you.`,
            template: "INVOICE_PAID",
            relatedType: "INVOICE",
            relatedId: invoice.id,
            dedupeKey: `INV-PAID-${invoice.id}`,
          });
        } catch (notificationError) {
          logEvent("warn", "billing", "invoice.payment_notification_failed", {
            correlationId: newCorrelationId("invoice-notify"),
            errorName: notificationError instanceof Error ? notificationError.name : "UnknownError",
          });
        }

        return ok({
          id: invoice.id,
          status: "PAID",
          settledBy: "WALLET",
          balanceAfter: result.balanceAfter,
        });
      } catch (err) {
        if (err instanceof WalletError && err.code === "INSUFFICIENT_FUNDS") {
          throw new ApiError(
            "INSUFFICIENT_FUNDS",
            "Wallet balance cannot cover this invoice — full amount or nothing (BR-010)",
          );
        }
        throw err;
      }
    }

    if (body.method === "EXTERNAL") {
      await db.$transaction(async (tx) => {
        const claimed = await tx.invoice.updateMany({
          where: { id: invoice.id, status: "ISSUED" },
          data: {
            status: "PAID",
            paidAt: new Date(),
            settledBy: "EXTERNAL",
            settlementRef: ledRef(invoice.id),
            description: `${
              invoice.description ? invoice.description + " — " : ""
            }external settlement recorded by ${user.name}`,
          },
        });

        if (claimed.count !== 1) {
          throw new ApiError(
            "INVALID_STATUS",
            "Invoice has already been settled or changed",
          );
        }

        await auditInTx(tx, {
          actor: user,
          action: "INVOICE_SETTLE",
          entityType: "Invoice",
          entityId: invoice.id,
          before: { status: "ISSUED" },
          after: {
            status: "PAID",
            method: "EXTERNAL",
            note: String(body.note ?? "external settlement"),
          },
        });
      });

      return ok({
        id: invoice.id,
        status: "PAID",
        settledBy: "EXTERNAL",
      });
    }

    throw new ApiError("VALIDATION", "method must be WALLET or EXTERNAL");
  });
}
