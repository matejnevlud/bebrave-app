import type { StripeBalanceTransaction, StripePayout } from "./stripe";

import { createResendClient } from "./resend";

import { stripePaymentId } from "@/lib/utils/stripe-payment-id";

export function paymentIdForTransaction(
  transaction: StripeBalanceTransaction,
): string | null {
  const source = transaction.source;

  return typeof source === "object"
    ? stripePaymentId(source?.payment_intent)
    : null;
}

function amount(value: number): string {
  return (value / 100).toFixed(2).replace(".", ",");
}

function date(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

export async function emailPayoutReport(
  payout: StripePayout,
  transactions: StripeBalanceTransaction[],
  invoices: Map<string, number>,
): Promise<string> {
  const recipient = process.env.STRIPE_PAYOUT_REPORT_EMAIL?.trim();

  if (!recipient || !/^[^\s,;@]+@[^\s,;@]+$/.test(recipient)) {
    throw new Error("Missing payout report recipient");
  }
  if (payout.currency !== "czk" || !transactions.length) {
    throw new Error("Expected a non-empty CZK payout");
  }
  const lines = [
    "ID výplaty;Datum výplaty;Datum pohybu UTC;Typ;Číslo faktury;ID platby Stripe;ID zdroje;ID pohybu;Částka;Poplatek;Čistá částka;Měna",
  ];
  let gross = 0;
  let fees = 0;
  let net = 0;
  let unmatched = 0;

  for (const item of transactions) {
    const paymentId = paymentIdForTransaction(item);
    const invoice = paymentId && invoices.get(paymentId);
    const source =
      typeof item.source === "string" ? item.source : item.source?.id;

    if (
      item.currency !== payout.currency ||
      ![item.amount, item.fee, item.net].every(Number.isSafeInteger) ||
      item.amount - item.fee !== item.net ||
      ![payout.id, item.type, item.id, source || "none"].every((s) =>
        /^[a-zA-Z][a-zA-Z0-9_]*$/.test(s),
      )
    ) {
      throw new Error("Invalid Stripe balance transaction");
    }

    if (!invoice) unmatched++;
    gross += item.amount;
    fees += item.fee;
    net += item.net;
    lines.push(
      [
        payout.id,
        date(payout.arrival_date),
        date(item.created),
        item.type,
        invoice ?? "",
        paymentId ?? "",
        source ?? "",
        item.id,
        amount(item.amount),
        amount(item.fee),
        amount(item.net),
        "CZK",
      ].join(";"),
    );
  }

  if (net !== payout.amount) throw new Error("Stripe payout total mismatch");

  const result = await createResendClient().emails.send(
    {
      from: "BeBrave Studio <info@bebravestudio.cz>",
      to: [recipient],
      subject: `BeBrave Studio – výplata Stripe ${date(payout.arrival_date)} – ${amount(net)} Kč`,
      text: [
        "Dobrý den,",
        "",
        `v příloze posíláme rozpis výplaty Stripe ${payout.id}.`,
        `Očekávané připsání na účet podle Stripe ${date(payout.arrival_date)}.`,
        `Částka před poplatky ${amount(gross)} Kč, poplatky ${amount(fees)} Kč, čistá výplata ${amount(net)} Kč.`,
        "",
        "ID platby Stripe v CSV odpovídá ID na faktuře. Vratky mají zápornou částku.",
        unmatched
          ? `Počet pohybů bez přiřazené faktury je ${unmatched}. Pro kontrolu použijte ID pohybu ve Stripe.`
          : "Všechny pohyby mají přiřazenou fakturu.",
        "",
        "BeBrave Studio",
      ].join("\n"),
      attachments: [
        {
          filename: `stripe-${payout.id}.csv`,
          content: Buffer.from("\uFEFF" + lines.join("\r\n") + "\r\n"),
        },
      ],
    },
    { idempotencyKey: `bebrave-payout-${payout.id}` },
  );

  if (result.error || !result.data?.id) {
    throw new Error(
      `Payout report rejected by Resend: ${result.error?.name || "missing ID"}`,
    );
  }

  return result.data.id;
}
