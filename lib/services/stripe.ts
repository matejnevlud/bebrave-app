import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Card payments through Stripe Checkout (hosted payment page). Plain REST calls with the secret
 * key from STRIPE_SECRET_KEY, no Stripe SDK. Amounts are in haléře (hundredths of CZK), the same
 * unit the reservations table stores.
 */

const STRIPE_API = "https://api.stripe.com/v1";

/** How old a webhook signature may be (Stripe's own default). */
const SIGNATURE_TOLERANCE_SECONDS = 300;

type StripeParams = Record<string, string | number | ReadonlyArray<string>>;

export class StripeApiError extends Error {
  constructor(
    readonly status: number,
    readonly stripeMessage: string,
    readonly code: string | undefined,
    path: string,
  ) {
    super(`Stripe ${path} failed with ${status}: ${stripeMessage}`);
  }
}

/** Stripe's form encoding: nested keys in brackets, arrays as key[]=a&key[]=b. */
function formBody(params: StripeParams): string {
  const body = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) body.append(`${key}[]`, item);
    } else {
      body.append(key, String(value));
    }
  }

  return body.toString();
}

async function stripeRequest<T>(
  path: string,
  init: {
    method?: string;
    params?: StripeParams;
    idempotencyKey?: string;
  } = {},
): Promise<T> {
  const secretKey = process.env.STRIPE_SECRET_KEY;

  if (!secretKey) throw new Error("STRIPE_SECRET_KEY is not configured");

  const response = await fetch(`${STRIPE_API}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Stripe-Version": "2026-11-18.endive",
      ...(init.params
        ? { "Content-Type": "application/x-www-form-urlencoded" }
        : {}),
      // A repeated request with the same key gets Stripe's first answer, never a second refund.
      ...(init.idempotencyKey
        ? { "Idempotency-Key": init.idempotencyKey }
        : {}),
    },
    ...(init.params ? { body: formBody(init.params) } : {}),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw new StripeApiError(
      response.status,
      payload?.error?.message ?? "no message",
      payload?.error?.code,
      path,
    );
  }

  return payload as T;
}

export interface StripeCheckoutSession {
  id: string;
  url?: string | null;
  /** open, complete or expired. */
  status?: string;
  /** paid, unpaid or no_payment_required. */
  payment_status?: string;
  amount_total?: number | null;
  currency?: string | null;
  payment_intent?: string | { id: string } | null;
  metadata?: Record<string, string>;
}

export interface CheckoutSessionInput {
  reservationId: number;
  /** In haléře. */
  amount: number;
  description: string;
  customerEmail?: string | null;
  successUrl: string;
  cancelUrl: string;
  cancelToken: string;
}

/** Creates a Stripe Checkout Session for one reservation and returns its id and payment page. */
export async function createCheckoutSession(
  input: CheckoutSessionInput,
): Promise<{ id: string; url: string }> {
  const reservationId = String(input.reservationId);
  const params: StripeParams = {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
    locale: "cs",
    // Stripe replaces {CHECKOUT_SESSION_ID}; the success page confirms the payment with it.
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    client_reference_id: reservationId,
    "metadata[reservation_id]": reservationId,
    "metadata[cancel_token]": input.cancelToken,
    "payment_intent_data[description]": input.description.slice(0, 500),
    "payment_intent_data[metadata][reservation_id]": reservationId,
    "line_items[0][quantity]": 1,
    "line_items[0][price_data][currency]": "czk",
    "line_items[0][price_data][unit_amount]": input.amount,
    "line_items[0][price_data][product_data][name]":
      input.description.slice(0, 250) || `Rezervace ${reservationId}`,
  };

  if (input.customerEmail) params.customer_email = input.customerEmail;

  const session = await stripeRequest<StripeCheckoutSession>(
    "/checkout/sessions",
    { method: "POST", params },
  );

  if (!session?.id || !session.url) {
    throw new Error("Stripe returned no Checkout Session");
  }

  return { id: session.id, url: session.url };
}

export async function getCheckoutSession(
  sessionId: string,
): Promise<StripeCheckoutSession> {
  return stripeRequest<StripeCheckoutSession>(
    `/checkout/sessions/${encodeURIComponent(sessionId)}`,
  );
}

/**
 * Closes an open Checkout Session so it can no longer be paid. Returns the session's state after:
 * a session that was already paid or expired stays as it was.
 */
export async function expireCheckoutSession(
  sessionId: string,
): Promise<StripeCheckoutSession> {
  try {
    return await stripeRequest<StripeCheckoutSession>(
      `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
      { method: "POST" },
    );
  } catch (error) {
    // Stripe refuses to expire a session that is no longer open; read what it is instead.
    if (error instanceof StripeApiError && error.status === 400) {
      return getCheckoutSession(sessionId);
    }
    throw error;
  }
}

export function paymentIntentOf(session: StripeCheckoutSession): string | null {
  if (!session.payment_intent) return null;

  return typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent.id;
}

export function isCheckoutSessionId(value: string): boolean {
  return /^cs_(test|live)_[A-Za-z0-9]+$/.test(value);
}

export interface StripeRefund {
  id: string;
  /** pending, requires_action, succeeded, failed or canceled. */
  status: string;
  amount: number;
  currency: string;
}

export interface StripePaymentIntent {
  id: string;
  amount: number;
  amount_received: number;
  currency: string;
  status: string;
  latest_charge?: string | { id: string; amount_refunded: number } | null;
}

export async function getPaymentIntent(
  paymentIntentId: string,
): Promise<StripePaymentIntent> {
  return stripeRequest<StripePaymentIntent>(
    `/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge`,
  );
}

/** Sends `amount` haléřů of a paid PaymentIntent back to the customer's card. */
export async function createRefund(input: {
  paymentIntentId: string;
  amount: number;
  idempotencyKey: string;
  reservationId: number;
}): Promise<StripeRefund> {
  const refund = await stripeRequest<StripeRefund>("/refunds", {
    method: "POST",
    params: {
      payment_intent: input.paymentIntentId,
      amount: input.amount,
      reason: "requested_by_customer",
      "metadata[reservation_id]": String(input.reservationId),
    },
    idempotencyKey: input.idempotencyKey,
  });

  if (!refund?.id) throw new Error("Stripe returned no refund");

  return refund;
}

/**
 * Checks Stripe's `Stripe-Signature` header (t=…,v1=…): HMAC-SHA256 of "t.body" with the
 * webhook's signing secret, not older than five minutes.
 */
export function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string | undefined,
  now: number = Date.now(),
): boolean {
  if (!header || !secret) return false;

  const parts = header.split(",").map((part) => part.trim().split("="));
  const timestamp = Number(parts.find(([key]) => key === "t")?.[1]);
  const signatures = parts
    .filter(([key]) => key === "v1")
    .map(([, value]) => value ?? "");

  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const expected = Buffer.from(
    createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex"),
  );

  return signatures.some((signature) => {
    const given = Buffer.from(signature);

    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export interface StripePayout {
  id: string;
  livemode: boolean;
  status: string;
  reconciliation_status: string;
  automatic: boolean;
  amount: number;
  currency: string;
  arrival_date: number;
  balance_transaction: string | null;
}

export interface StripeBalanceTransaction {
  id: string;
  type: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  created: number;
  source: string | { id: string; payment_intent?: string | null } | null;
}

export async function getStripePayout(id: string): Promise<StripePayout> {
  return stripeRequest<StripePayout>(`/payouts/${encodeURIComponent(id)}`);
}

export async function getPayoutTransactions(
  payout: StripePayout,
): Promise<StripeBalanceTransaction[]> {
  const params = new URLSearchParams({
    payout: payout.id,
    limit: "100",
    "expand[]": "data.source",
  });
  const items: StripeBalanceTransaction[] = [];

  while (true) {
    const page = await stripeRequest<{
      data: StripeBalanceTransaction[];
      has_more: boolean;
    }>(`/balance_transactions?${params}`);

    for (const item of page.data) {
      if (item.id !== payout.balance_transaction) items.push(item);
    }
    if (!page.has_more) break;
    const cursor = page.data[page.data.length - 1]?.id;

    if (!cursor || cursor === params.get("starting_after")) {
      throw new Error("Missing Stripe pagination cursor");
    }
    params.set("starting_after", cursor);
  }

  return items;
}
