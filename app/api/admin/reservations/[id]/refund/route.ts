import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  invoicesTable,
  paymentRefundsTable,
  reservationsTable,
} from "@/db/schema";
import {
  createRefund,
  getCheckoutSession,
  getPaymentIntent,
  isCheckoutSessionId,
  paymentIntentOf,
  type StripeRefund,
} from "@/lib/services/stripe";
import { getAdminSession, isSuperAdminRequest } from "@/lib/server-auth";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class RefundUnavailableError extends Error {}

/**
 * The Stripe PaymentIntent of a paid card reservation and how much of it can still go back.
 * Reservations paid through Nexi before the switch to Stripe are refunded in Nexi's own admin.
 */
const getRefundablePayment = async (reservationId: number) => {
  const reservation = await db.query.reservationsTable.findFirst({
    where: eq(reservationsTable.id, reservationId),
  });

  if (!reservation) throw new RefundUnavailableError("Rezervace neexistuje.");
  if (reservation.paymentMethod !== "credit_card") {
    throw new RefundUnavailableError(
      "Přes Stripe lze vrátit jen platbu kartou.",
    );
  }
  if (
    !reservation.paymentTransactionId ||
    !isCheckoutSessionId(reservation.paymentTransactionId)
  ) {
    throw new RefundUnavailableError(
      "Tato rezervace byla zaplacena přes Nexi. Vraťte ji prosím v administraci Nexi.",
    );
  }

  let paymentIntentId = reservation.paymentOperationId;

  if (!paymentIntentId) {
    const session = await getCheckoutSession(reservation.paymentTransactionId);

    paymentIntentId = paymentIntentOf(session);
    if (!paymentIntentId || session.payment_status !== "paid") {
      throw new RefundUnavailableError("Rezervace nemá dokončenou platbu.");
    }
    await db
      .update(reservationsTable)
      .set({ paymentOperationId: paymentIntentId, updatedAt: new Date() })
      .where(eq(reservationsTable.id, reservation.id));
  }

  const paymentIntent = await getPaymentIntent(paymentIntentId);

  if (paymentIntent.status !== "succeeded") {
    throw new RefundUnavailableError("Platba není dokončená.");
  }

  const alreadyRefunded =
    paymentIntent.latest_charge &&
    typeof paymentIntent.latest_charge !== "string"
      ? paymentIntent.latest_charge.amount_refunded
      : 0;

  return {
    currency: paymentIntent.currency.toUpperCase(),
    maxAmount: Math.max(0, paymentIntent.amount_received - alreadyRefunded),
    paymentIntentId,
    reservation,
  };
};

const errorResponse = (error: unknown, fallback: string) => {
  console.error(fallback, error);

  return NextResponse.json(
    { error: error instanceof Error ? error.message : fallback },
    { status: error instanceof RefundUnavailableError ? 409 : 502 },
  );
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isSuperAdminRequest(request)) {
    return NextResponse.json(
      { error: "Admin access required" },
      { status: 403 },
    );
  }

  try {
    const { id } = await params;
    const reservationId = Number(id);

    if (!Number.isInteger(reservationId)) {
      return NextResponse.json(
        { error: "Invalid reservation ID" },
        { status: 400 },
      );
    }

    const { currency, maxAmount, paymentIntentId } =
      await getRefundablePayment(reservationId);

    if (maxAmount <= 0) {
      return NextResponse.json(
        { error: "Platba už byla vrácena celá." },
        { status: 409 },
      );
    }

    return NextResponse.json({
      captureOperationId: paymentIntentId,
      currency,
      defaultAmount: maxAmount,
      maxAmount,
      minAmount: 1,
    });
  } catch (error) {
    return errorResponse(error, "Refund lookup failed");
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isSuperAdminRequest(request)) {
    return NextResponse.json(
      { error: "Admin access required" },
      { status: 403 },
    );
  }

  try {
    const session = getAdminSession(request);
    const { id } = await params;
    const reservationId = Number(id);
    const body = (await request.json()) as {
      amount?: number;
      description?: string;
      requestId?: string;
    };
    const amount = Number(body.amount);

    if (!Number.isInteger(reservationId)) {
      return NextResponse.json(
        { error: "Invalid reservation ID" },
        { status: 400 },
      );
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return NextResponse.json(
        { error: "Refund amount must be a positive integer" },
        { status: 400 },
      );
    }
    if (!body.requestId || !UUID_PATTERN.test(body.requestId)) {
      return NextResponse.json(
        { error: "A valid refund request ID is required" },
        { status: 400 },
      );
    }

    const existingRefund = await db.query.paymentRefundsTable.findFirst({
      where: eq(paymentRefundsTable.idempotencyKey, body.requestId),
    });

    if (existingRefund?.status === "completed") {
      return NextResponse.json({ refund: existingRefund });
    }
    if (
      existingRefund &&
      (existingRefund.reservationId !== reservationId ||
        existingRefund.amount !== amount)
    ) {
      return NextResponse.json(
        { error: "Refund request ID was already used" },
        { status: 409 },
      );
    }

    const { currency, maxAmount, paymentIntentId, reservation } =
      await getRefundablePayment(reservationId);

    if (
      existingRefund &&
      existingRefund.captureOperationId !== paymentIntentId
    ) {
      return NextResponse.json(
        { error: "Refund request belongs to another payment" },
        { status: 409 },
      );
    }

    let refund = existingRefund;

    if (!refund) {
      if (amount > maxAmount) {
        return NextResponse.json(
          {
            error: `Vrátit lze nejvýše ${(maxAmount / 100).toFixed(2)} ${currency}.`,
          },
          { status: 400 },
        );
      }

      [refund] = await db
        .insert(paymentRefundsTable)
        .values({
          amount,
          captureOperationId: paymentIntentId,
          currency,
          description:
            body.description?.trim().slice(0, 500) ||
            `Refund for BeBrave reservation ${reservation.id}`,
          idempotencyKey: body.requestId,
          requestedBy: session?.username || "admin",
          reservationId,
        })
        .returning();
    }

    if (!refund) throw new Error("Refund could not be initialized");

    let stripeRefund: StripeRefund;

    try {
      // The same request ID makes Stripe answer a retry with the first refund, never a second one.
      stripeRefund = await createRefund({
        amount,
        idempotencyKey: body.requestId,
        paymentIntentId,
        reservationId,
      });

      await db
        .update(paymentRefundsTable)
        .set({
          error: null,
          refundOperationId: stripeRefund.id,
          status: "pending",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(paymentRefundsTable.id, refund.id),
            ne(paymentRefundsTable.status, "completed"),
          ),
        );
    } catch (error) {
      await db
        .update(paymentRefundsTable)
        .set({
          error: error instanceof Error ? error.message : "Refund failed",
          status: "unknown",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(paymentRefundsTable.id, refund.id),
            ne(paymentRefundsTable.status, "completed"),
          ),
        );

      throw error;
    }

    if (stripeRefund.status !== "succeeded") {
      return NextResponse.json(
        { operationId: stripeRefund.id, status: stripeRefund.status },
        { status: stripeRefund.status === "failed" ? 502 : 202 },
      );
    }

    const refundId = refund.id;

    await db.transaction(async (transaction) => {
      const completedRefunds = await transaction
        .update(paymentRefundsTable)
        .set({ status: "completed", updatedAt: new Date() })
        .where(
          and(
            eq(paymentRefundsTable.id, refundId),
            ne(paymentRefundsTable.status, "completed"),
          ),
        )
        .returning({ id: paymentRefundsTable.id });

      if (completedRefunds.length > 0) {
        const updatedReservations = await transaction
          .update(reservationsTable)
          .set({
            paymentStatus: sql<string>`CASE WHEN ${reservationsTable.refundedAmount} + ${amount} >= COALESCE(${reservationsTable.paymentAmount}, 0) THEN 'refunded' ELSE 'partially_refunded' END`,
            refundedAmount: sql`${reservationsTable.refundedAmount} + ${amount}`,
            updatedAt: new Date(),
          })
          .where(eq(reservationsTable.id, reservationId))
          .returning({ paymentStatus: reservationsTable.paymentStatus });
        const paymentStatus =
          updatedReservations[0]?.paymentStatus || "partially_refunded";

        await transaction
          .update(invoicesTable)
          .set({
            status: paymentStatus,
            updatedAt: new Date(),
          })
          .where(eq(invoicesTable.reservationId, reservationId));
      }
    });

    return NextResponse.json({
      amount,
      currency,
      operationId: stripeRefund.id,
      status: "REFUNDED",
    });
  } catch (error) {
    return errorResponse(error, "Refund failed");
  }
}
