// Stripe webhook: paid, failed and expired Checkout Sessions of card reservations.
import { NextRequest, NextResponse } from "next/server";

import {
  confirmCardPayment,
  failCardPayment,
  sendStripePayoutReport,
} from "@/db/actions";
import { verifyStripeSignature } from "@/lib/services/stripe";

interface StripeEvent {
  id?: string;
  type?: string;
  data?: {
    object?: {
      id?: string;
      metadata?: Record<string, string>;
    };
  };
}

const PAID_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);
const FAILED_EVENTS = new Set([
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
]);

export async function POST(request: NextRequest) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  // Stripe retries until the endpoint answers 2xx, so a missing secret only delays the events.
  if (!webhookSecret) {
    console.error("STRIPE_WEBHOOK_SECRET is not configured");

    return NextResponse.json(
      { error: "Webhook is not configured" },
      { status: 503 },
    );
  }

  // The signature covers the exact bytes Stripe sent.
  const rawBody = await request.text();

  if (
    !verifyStripeSignature(
      rawBody,
      request.headers.get("stripe-signature"),
      webhookSecret,
    )
  ) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  let event: StripeEvent;

  try {
    event = JSON.parse(rawBody) as StripeEvent;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (
    event.type === "payout.paid" ||
    event.type === "payout.reconciliation_completed"
  ) {
    try {
      const outcome = await sendStripePayoutReport(
        rawBody,
        request.headers.get("stripe-signature"),
      );

      console.log("Stripe payout report", { event: event.id, outcome });

      return NextResponse.json({ received: true, outcome });
    } catch (error) {
      console.error(
        "Stripe payout report failed",
        event.id,
        error instanceof Error ? error.message : "unknown",
      );

      return NextResponse.json({ error: "Retry" }, { status: 500 });
    }
  }

  const session = event.data?.object;
  const reservationId = Number(session?.metadata?.reservation_id);
  const isPaidEvent = PAID_EVENTS.has(event.type ?? "");
  const isFailedEvent = FAILED_EVENTS.has(event.type ?? "");

  // Other events, and sessions this app did not create, are acknowledged and ignored.
  if (
    (!isPaidEvent && !isFailedEvent) ||
    !session?.id ||
    !Number.isInteger(reservationId) ||
    reservationId <= 0
  ) {
    return NextResponse.json({ received: true, ignored: true });
  }

  if (isPaidEvent) {
    const outcome = await confirmCardPayment(reservationId, session.id);

    console.log("Stripe webhook handled", {
      event: event.id,
      type: event.type,
      reservationId,
      outcome,
    });

    // A non-2xx answer makes Stripe send the event again later.
    if (outcome === "failed") {
      return NextResponse.json({ error: "Retry" }, { status: 500 });
    }

    return NextResponse.json({ received: true, outcome });
  }

  const cancelled = await failCardPayment(reservationId, session.id);

  console.log("Stripe webhook handled", {
    event: event.id,
    type: event.type,
    reservationId,
    cancelled,
  });

  return NextResponse.json({ received: true, cancelled });
}
