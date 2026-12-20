"use server";

import type { ReservationFormData } from "@/lib/utils/form-storage";

import { randomUUID } from "node:crypto";

import {
  desc,
  eq,
  max,
  or,
  sql,
  and,
  gte,
  lt,
  isNull,
  inArray,
} from "drizzle-orm";

import { db } from "@/db";
import {
  Class,
  classesTable,
  ClassType,
  classTypesTable,
  ClassTypeWithRelations,
  ClassWithRelations,
  reservationsTable,
  pendingBillingTable,
  stripePayoutReportsTable,
  Trainer,
  trainersTable,
  TrainerWithRelations,
  trainerClassTypesTable,
  invoicesTable,
  vouchersTable,
  Voucher,
} from "@/db/schema";
import {
  generateUniqueVoucherCodes,
  normalizeVoucherCode,
  isValidVoucherCodeFormat,
} from "@/lib/utils/voucher-codes";
import { reservationEmail } from "@/db/reservation_email";
import { reservation500Email } from "@/db/reservation_500_email";
import { monthlyInvoiceSummaryEmail } from "@/db/monthly_invoice_summary_email";
import { PDFMonthlySummaryService } from "@/lib/services/pdf-monthly-summary";
import {
  createCheckoutSession,
  expireCheckoutSession,
  getCheckoutSession,
  getStripePayout,
  getPayoutTransactions,
  verifyStripeSignature,
  isCheckoutSessionId,
  paymentIntentOf,
  StripeApiError,
  type StripeCheckoutSession,
} from "@/lib/services/stripe";
import {
  parseAllowedPaymentMethods,
  STRIPE_MIN_CZK,
} from "@/lib/utils/payment-methods";
import { toHalere } from "@/lib/utils/money";
import { PDFInvoiceService } from "@/lib/services/pdf-invoice";
import { generateSecureInvoicePdfUrl } from "@/lib/invoice-security";
import { picnicReservationEmail } from "@/db/picnic_reservation_email";
import {
  emailPayoutReport,
  paymentIdForTransaction,
} from "@/lib/services/payout-report";
import { createResendClient } from "@/lib/services/resend";

export async function getTrainers(): Promise<TrainerWithRelations[]> {
  const data = await db.query.trainersTable.findMany({
    with: {
      trainerClassTypes: {
        with: {
          classType: true,
        },
      },
      classes: {
        with: {
          classType: true,
          reservations: true,
        },
      },
    },
  });

  return data as TrainerWithRelations[];
}

export async function createTrainer(
  trainerData: Partial<Trainer>,
): Promise<TrainerWithRelations | null> {
  try {
    if (!trainerData.name || !trainerData.email) {
      throw new Error("Missing required fields to create a trainer");
    }

    const [newTrainer] = await db
      .insert(trainersTable)
      .values(trainerData as any)
      .returning();

    const trainerWithRelations = await db.query.trainersTable.findFirst({
      where: eq(trainersTable.id, newTrainer.id),
      with: {
        trainerClassTypes: {
          with: {
            classType: true,
          },
        },
        classes: {
          with: {
            classType: true,
            reservations: true,
          },
        },
      },
    });

    return trainerWithRelations as TrainerWithRelations;
  } catch (error) {
    console.error("Error creating trainer:", error);
    throw new Error(
      "Nastala se chyba při vytváření trenéra. Zkuste to prosím znovu později.",
    );
  }
}

export async function updateTrainer(
  trainerId: number | undefined,
  trainerData: Partial<Trainer>,
): Promise<TrainerWithRelations | null> {
  try {
    if (!trainerId) {
      throw new Error("Trainer ID is required to update a trainer");
    }

    if (trainerData.id) delete trainerData.id;

    const updatedTrainer = await db
      .update(trainersTable)
      .set(trainerData)
      .where(eq(trainersTable.id, trainerId))
      .returning();

    if (updatedTrainer.length === 0) {
      return null;
    }

    const trainerWithRelations = await db.query.trainersTable.findFirst({
      where: eq(trainersTable.id, trainerId),
      with: {
        trainerClassTypes: {
          with: {
            classType: true,
          },
        },
        classes: {
          with: {
            classType: true,
            reservations: true,
          },
        },
      },
    });

    return trainerWithRelations as TrainerWithRelations;
  } catch (error) {
    console.error("Error updating trainer:", error);
    throw new Error(
      "Nastala se chyba při aktualizaci trenéra. Zkuste to prosím znovu později.",
    );
  }
}

export async function deleteTrainer(trainerId: number): Promise<boolean> {
  try {
    const result = await db
      .delete(trainersTable)
      .where(eq(trainersTable.id, trainerId));

    return true;
  } catch (error) {
    console.error("Error deleting trainer:", error);
    throw new Error(
      "Nastala se chyba při mazání trenéra. Zkuste to prosím znovu později.",
    );
  }
}

export async function getClassTypes(): Promise<ClassTypeWithRelations[]> {
  const data = await db.query.classTypesTable.findMany({
    with: {
      trainerClassTypes: {
        with: {
          trainer: true,
        },
      },
      classes: {
        with: {
          trainer: true,
          secondTrainer: true,
          reservations: true,
        },
      },
    },
  });

  return data as any;
}

export async function getHomepageClassTypes(): Promise<
  ClassTypeWithRelations[]
> {
  const data = await db.query.classTypesTable.findMany({
    where: eq(classTypesTable.isShownOnHomepage, true),
    with: {
      trainerClassTypes: {
        with: {
          trainer: true,
        },
      },
      classes: {
        with: {
          trainer: true,
          secondTrainer: true,
          reservations: true,
        },
      },
    },
  });

  return data as any;
}

export async function getPromoClassType(): Promise<ClassTypeWithRelations> {
  const data = await db.query.classTypesTable.findFirst({
    where: eq(classTypesTable.isShownAsPromo, true),
    with: {
      trainerClassTypes: {
        with: {
          trainer: true,
        },
      },
      classes: {
        with: {
          trainer: true,
          secondTrainer: true,
          reservations: true,
        },
      },
    },
  });

  return data as any;
}

export async function getClasses(
  includePastDays: number = 0,
  includeCancelled: boolean = false,
): Promise<ClassWithRelations[]> {
  let data = await db.query.classesTable.findMany({
    where: includeCancelled ? undefined : isNull(classesTable.deletedAt),
    with: {
      classType: true,
      trainer: true,
      secondTrainer: true,
      reservations: true,
    },
  });

  // Sort classes by date and then by time, the time is in HH:MM format so it can be sorted as a string
  data = data.sort((a, b) => {
    const dateA = new Date(a.date + "T" + a.time);
    const dateB = new Date(b.date + "T" + b.time);

    return dateA.getTime() - dateB.getTime() || a.id - b.id;
  });

  // Filter out classes that are in the past. When includePastDays is set,
  // keep everything from the start of that day (e.g. 1 = since midnight yesterday).
  const cutoff = new Date();

  if (includePastDays > 0) {
    cutoff.setDate(cutoff.getDate() - includePastDays);
    cutoff.setHours(0, 0, 0, 0);
  }

  data = data.filter((classItem) => {
    const classDate = new Date(classItem.date + "T" + classItem.time);

    return classDate.getTime() >= cutoff.getTime();
  });

  return data as ClassWithRelations[];
}

export async function getOlderClasses(
  beforeDate: string,
  beforeTime: string,
  beforeId: number,
  includeCancelled: boolean = false,
  pageSize: number = 50,
): Promise<{ classes: ClassWithRelations[]; hasMore: boolean }> {
  const olderThanCursor = or(
    lt(classesTable.date, beforeDate),
    and(
      eq(classesTable.date, beforeDate),
      or(
        lt(classesTable.time, beforeTime),
        and(eq(classesTable.time, beforeTime), lt(classesTable.id, beforeId)),
      ),
    ),
  );
  const data = await db.query.classesTable.findMany({
    where: includeCancelled
      ? olderThanCursor
      : and(isNull(classesTable.deletedAt), olderThanCursor),
    orderBy: [
      desc(classesTable.date),
      desc(classesTable.time),
      desc(classesTable.id),
    ],
    limit: pageSize + 1,
    with: {
      classType: true,
      trainer: true,
      secondTrainer: true,
      reservations: true,
    },
  });
  const hasMore = data.length > pageSize;
  const classes = data.slice(0, pageSize).reverse();

  return { classes: classes as ClassWithRelations[], hasMore };
}

export async function getClassById(
  classId: number,
): Promise<ClassWithRelations | null> {
  const classWithRelations = await db.query.classesTable.findFirst({
    where: eq(classesTable.id, classId),
    with: {
      classType: true,
      trainer: true,
      secondTrainer: true,
      reservations: true,
    },
  });

  return (classWithRelations as ClassWithRelations | undefined) ?? null;
}

export async function createClass(
  classData: Partial<Class>,
): Promise<ClassWithRelations | null> {
  try {
    // Ensure classData has all required fields
    if (
      !classData.classTypeId ||
      !classData.trainerId ||
      !classData.date ||
      !classData.time ||
      !classData.location ||
      !classData.capacity
    ) {
      throw new Error("Missing required fields to create a class");
    }

    console.log(classData);
    // Insert the new class into the database
    const [newClass] = await db
      .insert(classesTable)
      .values(classData as any)
      .returning();

    // Fetch the newly created class with relations
    const classWithRelations = await db.query.classesTable.findFirst({
      where: eq(classesTable.id, newClass.id),
      with: {
        classType: true,
        trainer: true,
        secondTrainer: true,
        reservations: true,
      },
    });

    return classWithRelations as ClassWithRelations;
  } catch (error) {
    console.error("Error creating class:", error);
    throw new Error(
      "Nastala se chyba při vytváření lekce. Zkuste to prosím znovu později.",
    );
  }
}

export async function updateClass(
  classId: number | undefined,
  classData: Partial<Class>,
): Promise<ClassWithRelations | null> {
  try {
    if (!classId) {
      throw new Error("Class ID is required to update a class");
    }

    //strip id from classData if it exists
    if (classData.id) delete classData.id;

    const updatedClass = await db
      .update(classesTable)
      .set(classData)
      .where(eq(classesTable.id, classId))
      .returning();

    if (updatedClass.length === 0) {
      return null;
    }

    // Fetch the updated class with relations
    const classWithRelations = await db.query.classesTable.findFirst({
      where: eq(classesTable.id, classId),
      with: {
        classType: true,
        trainer: true,
        secondTrainer: true,
        reservations: true,
      },
    });

    return classWithRelations as ClassWithRelations;
  } catch (error) {
    console.error("Error updating class:", error);
    throw new Error(
      "Nastala se chyba při aktualizaci lekce. Zkuste to prosím znovu později.",
    );
  }
}

export async function deleteClass(classId: number): Promise<boolean> {
  try {
    // Soft delete, so the cancelled class stays visible in the admin overview
    await db
      .update(classesTable)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(classesTable.id, classId));

    return true;
  } catch (error) {
    console.error("Error deleting class:", error);
    throw new Error(
      "Nastala se chyba při mazání lekce. Zkuste to prosím znovu později.",
    );
  }
}

export async function deleteClassType(classTypeId: number): Promise<boolean> {
  try {
    // Delete the class type from the database
    const result = await db
      .delete(classTypesTable)
      .where(eq(classTypesTable.id, classTypeId));

    return true;
  } catch (error) {
    console.error("Error deleting class type:", error);
    throw new Error(
      "Nastala se chyba při mazání typu lekce. Zkuste to prosím znovu později.",
    );
  }
}

export async function createClassType(
  classTypeData: Partial<ClassType>,
  trainerIds?: number[],
): Promise<ClassTypeWithRelations | null> {
  try {
    // Ensure classTypeData has all required fields
    if (!classTypeData.name || !classTypeData.price) {
      throw new Error("Missing required fields to create a class type");
    }

    // Set default payment methods if not provided
    if (!classTypeData.allowedPaymentMethods) {
      classTypeData.allowedPaymentMethods = "credit_card,qr,osobne";
    }

    // Insert the new class type into the database
    const [newClassType] = await db
      .insert(classTypesTable)
      .values(classTypeData as any)
      .returning();

    // Handle trainer associations if provided
    if (trainerIds && trainerIds.length > 0) {
      const associations = trainerIds.map((trainerId) => ({
        classTypeId: newClassType.id,
        trainerId: trainerId,
      }));

      await db.insert(trainerClassTypesTable).values(associations);
    }

    // Fetch the newly created class type with relations
    const classTypeWithRelations = await db.query.classTypesTable.findFirst({
      where: eq(classTypesTable.id, newClassType.id),
      with: {
        trainerClassTypes: {
          with: {
            trainer: true,
          },
        },
        classes: {
          with: {
            trainer: true,
            secondTrainer: true,
            reservations: true,
          },
        },
      },
    });

    return classTypeWithRelations as any as ClassTypeWithRelations;
  } catch (error) {
    console.error("Error creating class type:", error);
    throw new Error(
      "Nastala se chyba při vytváření typu lekce. Zkuste to prosím znovu později.",
    );
  }
}

export async function setAllClassTypesNotShownAsPromo() {
  await db
    .update(classTypesTable)
    .set({ isShownAsPromo: false })
    .where(eq(classTypesTable.isShownAsPromo, true));
}

export async function updateClassType(
  classTypeId: number | undefined,
  classTypeData: Partial<ClassType>,
  trainerIds?: number[],
): Promise<ClassTypeWithRelations | null> {
  try {
    if (!classTypeId) {
      throw new Error("Class Type ID is required to update a class type");
    }

    //strip id from classTypeData if it exists
    if (classTypeData.id) delete classTypeData.id;

    // Ensure allowedPaymentMethods is set if not provided
    if (!classTypeData.allowedPaymentMethods) {
      classTypeData.allowedPaymentMethods = "credit_card,qr,osobne";
    }

    const updatedClassType = await db
      .update(classTypesTable)
      .set(classTypeData)
      .where(eq(classTypesTable.id, classTypeId))
      .returning();

    if (updatedClassType.length === 0) {
      return null;
    }

    // Handle trainer associations if provided
    if (trainerIds !== undefined) {
      // First, delete all existing associations
      await db
        .delete(trainerClassTypesTable)
        .where(eq(trainerClassTypesTable.classTypeId, classTypeId));

      // Then add new associations
      if (trainerIds.length > 0) {
        const associations = trainerIds.map((trainerId) => ({
          classTypeId: classTypeId,
          trainerId: trainerId,
        }));

        await db.insert(trainerClassTypesTable).values(associations);
      }
    }

    // Fetch the updated class type with relations
    const classTypeWithRelations = await db.query.classTypesTable.findFirst({
      where: eq(classTypesTable.id, classTypeId),
      with: {
        trainerClassTypes: {
          with: {
            trainer: true,
          },
        },
        classes: {
          with: {
            trainer: true,
            secondTrainer: true,
            reservations: true,
          },
        },
      },
    });

    return classTypeWithRelations as any as ClassTypeWithRelations;
  } catch (error) {
    console.error("Error updating class type:", error);
    throw new Error(
      "Nastala se chyba při aktualizaci typu lekce. Zkuste to prosím znovu později.",
    );
  }
}

/** "st 16. 12. 2026" for the payment page; the raw value when it is not a date. */
function formatClassDate(date: string): string {
  const parsed = new Date(date);

  if (Number.isNaN(parsed.getTime())) return date;

  return parsed.toLocaleDateString("cs-CZ", {
    weekday: "short",
    day: "numeric",
    month: "numeric",
    year: "numeric",
  });
}

function getBaseUrl(): string {
  return process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : process.env.NODE_ENV === "development"
      ? "http://localhost:3000"
      : "https://bebravestudio.cz";
}

export async function createReservation(
  classId: number,
  expectedPrice: number,
  userData: ReservationFormData & { voucherCode?: string },
): Promise<true | string | { error: string }> {
  try {
    const classFromDb = await db.query.classesTable.findFirst({
      where: and(eq(classesTable.id, classId), isNull(classesTable.deletedAt)),
      with: { classType: true, trainer: true },
    });

    if (!classFromDb) return { error: "Lekce už není dostupná." };

    const { price, allowedPaymentMethods } = classFromDb.classType;
    const methods = parseAllowedPaymentMethods(allowedPaymentMethods);
    const paymentMethod = userData.paymentMethod;

    if (expectedPrice !== price) {
      return {
        error:
          "Cena lekce se změnila. Obnovte prosím stránku a vyberte lekci znovu.",
      };
    }
    const contact = {
      firstName: userData.firstName.trim(),
      lastName: userData.lastName.trim(),
      email: userData.email.trim(),
      phone: userData.phone.trim(),
    };

    if (
      Object.values(contact).some(
        (value) => !value || value.length > 255 || /[<>]/.test(value),
      )
    ) {
      return { error: "Zkontrolujte prosím osobní údaje." };
    }

    const paymentAmount = toHalere(price);

    if (paymentMethod === "credit_card" && methods.allowCreditCard) {
      if (price < STRIPE_MIN_CZK) {
        return {
          error: `Platba kartou je možná od ${STRIPE_MIN_CZK} Kč. Kontaktujte prosím studio.`,
        };
      }

      const street = userData.address?.trim();
      const zip = userData.postalCode?.trim();
      const city = userData.city?.trim();
      const country = userData.country?.trim();
      const address = [
        street,
        `${zip} ${city}`,
        country === "Česká republika" ? null : country,
      ]
        .filter(Boolean)
        .join(", ");

      if (
        !street ||
        !zip ||
        !city ||
        !country ||
        address.length > 500 ||
        /[<>]/.test(address)
      ) {
        return { error: "Zkontrolujte prosím fakturační adresu." };
      }

      const reservation = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(reservationsTable)
          .values({
            ...contact,
            classId,
            status: "pending_payment",
            paymentMethod,
            paymentStatus: "pending",
            paymentAmount,
            paymentCurrency: "CZK",
          })
          .returning({ id: reservationsTable.id });

        await tx
          .insert(pendingBillingTable)
          .values({ reservationId: created.id, address });

        return created;
      });

      const baseUrl = getBaseUrl();
      const cancelToken = randomUUID();

      try {
        const checkoutSession = await createCheckoutSession({
          reservationId: reservation.id,
          amount: paymentAmount,
          description: `${classFromDb.classType.name} - ${classFromDb.trainer.name}, ${formatClassDate(classFromDb.date)} ${classFromDb.time}`,
          customerEmail: contact.email,
          successUrl: `${baseUrl}/reservation/payment/success?reservationId=${reservation.id}&session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${baseUrl}/reservation/payment/cancel?reservationId=${reservation.id}&token=${cancelToken}`,
          cancelToken,
        });

        await db
          .update(reservationsTable)
          .set({ paymentTransactionId: checkoutSession.id })
          .where(eq(reservationsTable.id, reservation.id));

        return checkoutSession.url;
      } catch (error) {
        await closePendingPayment(reservation.id, "failed");
        throw error;
      }
    }

    if (paymentMethod === "voucher" && userData.voucherCode) {
      const validation = await validateVoucherCode(
        userData.voucherCode,
        classFromDb.classTypeId,
      );
      const voucher = validation.voucher;

      if (!validation.valid || !voucher) {
        return { error: validation.error || "Neplatný voucher." };
      }
      const reservation = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(reservationsTable)
          .values({
            ...contact,
            classId,
            paymentMethod,
            status: "confirmed",
            paymentStatus: "completed",
            paymentAmount: 0,
            voucherId: voucher.id,
          })
          .returning({ id: reservationsTable.id });
        const [used] = await tx
          .update(vouchersTable)
          .set({
            status: "used",
            usedAt: new Date(),
            reservationId: created.id,
          })
          .where(
            and(
              eq(vouchersTable.id, voucher.id),
              eq(vouchersTable.status, "available"),
            ),
          )
          .returning({ id: vouchersTable.id });

        if (!used) throw new Error("Voucher already used");

        return created;
      });

      await sendConfirmationEmail(
        classFromDb,
        contact,
        paymentMethod,
        reservation.id,
      );

      return true;
    }

    if (paymentMethod !== "osobne" || !methods.allowOnsite) {
      return { error: "Zvolte prosím dostupný způsob platby." };
    }
    const [reservation] = await db
      .insert(reservationsTable)
      .values({
        ...contact,
        classId,
        paymentMethod,
        status: "confirmed",
        paymentStatus: "pending",
        paymentAmount,
      })
      .returning({ id: reservationsTable.id });

    await sendConfirmationEmail(
      classFromDb,
      contact,
      paymentMethod,
      reservation.id,
    );

    return true;
  } catch (error) {
    console.error("Error creating reservation:", {
      classId,
      reason: error instanceof Error ? error.name : "Unknown error",
      status: error instanceof StripeApiError ? error.status : undefined,
      code: error instanceof StripeApiError ? error.code : undefined,
    });

    return {
      error: "Rezervaci se nepodařilo odeslat. Zkuste to prosím znovu později.",
    };
  }
}

// Process payment result and finalize reservation
export async function getReservationWithDetails(reservationId: number) {
  try {
    const reservation = await db.query.reservationsTable.findFirst({
      where: eq(reservationsTable.id, reservationId),
      with: {
        class: {
          with: {
            classType: true,
            trainer: true,
          },
        },
      },
    });

    return reservation;
  } catch (error) {
    console.error("Error fetching reservation details:", error);

    return null;
  }
}

export type CardPaymentOutcome =
  | "paid"
  | "already_paid"
  | "not_paid"
  | "failed"
  | "unknown_payment";

/**
 * The Checkout Session of a card reservation, read from Stripe. Only a session this reservation
 * started counts: its id is stored on the reservation and names the reservation in metadata.
 */
async function loadCardSession(
  reservationId: number,
  sessionId: string,
): Promise<{
  reservation: typeof reservationsTable.$inferSelect;
  session: StripeCheckoutSession;
} | null> {
  if (!Number.isInteger(reservationId) || !isCheckoutSessionId(sessionId)) {
    return null;
  }

  const reservation = await db.query.reservationsTable.findFirst({
    where: eq(reservationsTable.id, reservationId),
  });

  if (
    !reservation ||
    reservation.paymentMethod !== "credit_card" ||
    reservation.paymentTransactionId !== sessionId
  ) {
    return null;
  }

  const session = await getCheckoutSession(sessionId);

  if (session.metadata?.reservation_id !== String(reservationId)) return null;

  return { reservation, session };
}

/**
 * Confirms a card reservation once Stripe says its Checkout Session is paid with the full price.
 * Called from the success page (customer is back from Stripe) and from the webhook; whichever is
 * first confirms, the other finds it done.
 */
export async function confirmCardPayment(
  reservationId: number,
  sessionId: string,
): Promise<CardPaymentOutcome> {
  try {
    const loaded = await loadCardSession(reservationId, sessionId);

    if (!loaded) return "unknown_payment";

    const { reservation, session } = loaded;

    if (reservation.paymentStatus === "completed") return "already_paid";
    if (reservation.paymentStatus !== "pending") return "unknown_payment";
    if (
      session.payment_status !== "paid" ||
      session.amount_total !== reservation.paymentAmount ||
      session.currency?.toLowerCase() !== "czk"
    ) {
      return "not_paid";
    }

    const paymentIntentId = paymentIntentOf(session);

    if (!paymentIntentId) return "failed";

    return await finalizeReservationPayment(reservationId, paymentIntentId);
  } catch (error) {
    console.error("Error confirming card payment:", error);

    return "failed";
  }
}

/**
 * Cancels a card reservation whose Checkout Session can no longer be paid (expired, or an
 * asynchronous payment failed). Called from the webhook only.
 */
export async function failCardPayment(
  reservationId: number,
  sessionId: string,
): Promise<boolean> {
  const loaded = await loadCardSession(reservationId, sessionId);

  if (!loaded || loaded.session.payment_status === "paid") return false;
  if (
    loaded.session.status !== "expired" &&
    !(
      loaded.session.status === "complete" &&
      loaded.session.payment_status === "unpaid"
    )
  )
    return false;

  return closePendingPayment(reservationId, "failed");
}

async function closePendingPayment(
  reservationId: number,
  paymentStatus: "failed" | "cancelled",
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const closed = await tx
      .update(reservationsTable)
      .set({ status: "cancelled", paymentStatus, updatedAt: new Date() })
      .where(
        and(
          eq(reservationsTable.id, reservationId),
          eq(reservationsTable.paymentStatus, "pending"),
          eq(reservationsTable.status, "pending_payment"),
        ),
      )
      .returning({ id: reservationsTable.id });

    if (!closed.length) return false;

    await tx
      .delete(pendingBillingTable)
      .where(eq(pendingBillingTable.reservationId, reservationId));

    return true;
  });
}

async function finalizeReservationPayment(
  reservationId: number,
  paymentIntentId: string,
): Promise<CardPaymentOutcome> {
  const reservation = await getReservationWithDetails(reservationId);

  if (!reservation || !reservation.paymentAmount) return "failed";

  const paidClass = {
    ...reservation.class,
    classType: {
      ...reservation.class.classType,
      price: reservation.paymentAmount / 100,
    },
  };
  const confirmed = await db.transaction(async (tx) => {
    const rows = await tx
      .update(reservationsTable)
      .set({
        status: "confirmed",
        paymentStatus: "completed",
        paymentOperationId: paymentIntentId,
        paymentCompletedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(reservationsTable.id, reservationId),
          eq(reservationsTable.paymentStatus, "pending"),
          eq(reservationsTable.status, "pending_payment"),
        ),
      )
      .returning({ id: reservationsTable.id });

    if (!rows.length) return false;

    const [billing] = await tx
      .delete(pendingBillingTable)
      .where(eq(pendingBillingTable.reservationId, reservationId))
      .returning({ address: pendingBillingTable.address });

    await generateInvoice(
      tx,
      reservationId,
      paidClass,
      reservation,
      billing?.address ?? null,
    );

    return true;
  });

  if (!confirmed) {
    const current = await getReservationWithDetails(reservationId);

    return current?.paymentStatus === "completed"
      ? "already_paid"
      : "unknown_payment";
  }

  await sendConfirmationEmail(
    paidClass,
    reservation,
    "credit_card",
    reservationId,
  );

  return "paid";
}

async function generateInvoice(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  reservationId: number,
  classWithRelations: any,
  userData: typeof reservationsTable.$inferSelect,
  customerAddress: string | null,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('bebrave.invoiceNumber'))`,
  );
  const [lastInvoice] = await tx
    .select({ invoiceNumber: max(invoicesTable.invoiceNumber) })
    .from(invoicesTable);
  const nextInvoiceNumber = (lastInvoice?.invoiceNumber || 0) + 1;
  const totalAmountInCents = toHalere(classWithRelations.classType.price);

  // Calculate VAT (21% is already included in the total price)
  const vatRate = 21;
  const vatMultiplier = 1 + vatRate / 100; // 1.21
  const amountWithoutVatInCents = Math.round(
    totalAmountInCents / vatMultiplier,
  );
  const vatAmountInCents = totalAmountInCents - amountWithoutVatInCents;

  // Get class date for DUZP (date of taxable supply)
  const classDate = new Date(classWithRelations.date);

  const [invoice] = await tx
    .insert(invoicesTable)
    .values({
      invoiceNumber: nextInvoiceNumber,
      reservationId: reservationId,
      amount: amountWithoutVatInCents, // Amount without VAT
      vatRate: vatRate,
      vatAmount: vatAmountInCents,
      totalAmount: totalAmountInCents, // Total amount including VAT
      description: `${classWithRelations.classType.name} - ${classWithRelations.trainer.name}`,
      customerName: `${userData.firstName} ${userData.lastName}`,
      customerEmail: userData.email,
      customerPhone: userData.phone,
      customerAddress: customerAddress,
      duzp: classDate, // Date of taxable supply (class date)
      paymentMethod: "credit_card",
      status: "paid",
    })
    .returning();

  const pdfUrl = generateSecureInvoicePdfUrl(
    getBaseUrl(),
    invoice.id,
    invoice.customerEmail || "",
    invoice.createdAt,
  );

  await tx
    .update(invoicesTable)
    .set({ pdfUrl })
    .where(eq(invoicesTable.id, invoice.id));
}

// Send confirmation email
async function sendConfirmationEmail(
  classWithRelations: any,
  userData: any,
  paymentMethod: string,
  reservationId?: number,
): Promise<void> {
  try {
    // Validate email address exists
    if (!userData?.email) {
      console.error("No email address provided for confirmation email", {
        paymentMethod,
        reservationId,
        userData: userData
          ? { firstName: userData.firstName, lastName: userData.lastName }
          : null,
      });

      return;
    }

    console.log(
      `Sending confirmation email for ${paymentMethod} payment to ${userData.email}`,
    );

    let htmlString = reservationEmail;

    if (classWithRelations.classTypeId === 21) htmlString = reservation500Email;
    if (classWithRelations.classTypeId === 24)
      htmlString = picnicReservationEmail;

    // Replace placeholders with actual data
    htmlString = htmlString.replace("{{studio_name}}", "BeBrave Studio");
    htmlString = htmlString.replace(
      "{{first_name}}",
      userData?.firstName || "Zákazník",
    );

    // Add custom email message if it exists
    let customMessageHtml = "";

    if (
      classWithRelations.classType.customEmailMessage &&
      classWithRelations.classType.customEmailMessage.trim() !== ""
    ) {
      customMessageHtml = `
        <div style="background:#f0f9ff;border:1px solid #3b82f6;border-radius:6px;padding:16px 20px;margin:16px 0;">
          <p style="margin:0 0 16px 0;font-size:14px;color:#1f2937;">${classWithRelations.classType.customEmailMessage}</p>
        </div>`;
    }
    htmlString = htmlString.replace(
      "{{custom_email_message}}",
      customMessageHtml,
    );
    htmlString = htmlString.replace(
      "{{date}}",
      new Date(classWithRelations?.date ?? -1).toLocaleDateString("cs-CZ", {
        weekday: "long",
      }) +
        ", " +
        new Date(classWithRelations?.date ?? -1).toLocaleDateString("cs-CZ", {
          year: "numeric",
          month: "long",
          day: "numeric",
        }),
    );
    htmlString = htmlString.replace(
      "{{time}}",
      classWithRelations?.time || "Neznámý čas",
    );
    htmlString = htmlString.replace(
      "{{class_name}}",
      classWithRelations.classType.name,
    );
    htmlString = htmlString.replace(
      "{{trainer_name}}",
      classWithRelations.trainer.name,
    );
    htmlString = htmlString.replace(
      "{{price}}",
      classWithRelations.classType.price
        ? `${classWithRelations.classType.price} Kč`
        : "Cena není stanovena",
    );

    // Add payment method info
    const paymentMethodText =
      paymentMethod === "credit_card"
        ? "Kreditní kartou (uhrazeno)"
        : paymentMethod === "qr_payment"
          ? "QR platba"
          : paymentMethod === "voucher"
            ? "Voucher (uhrazeno)"
            : "Na místě";

    htmlString = htmlString.replace("{{payment_method}}", paymentMethodText);

    // Add invoice URL placeholder (will be replaced below if invoice exists)
    let invoiceUrlText = "";

    const shouldIncludeInvoice = paymentMethod === "credit_card";

    if (reservationId && shouldIncludeInvoice) {
      // Get invoice to show invoice number and create link
      try {
        const invoice = await db.query.invoicesTable.findFirst({
          where: eq(invoicesTable.reservationId, reservationId),
        });

        if (invoice) {
          const pdfDownloadUrl =
            invoice.pdfUrl ||
            generateSecureInvoicePdfUrl(
              "https://bebravestudio.cz",
              invoice.id,
              invoice.customerEmail || "",
              invoice.createdAt,
            );

          invoiceUrlText = `
        <tr>
          <td style="padding:0 40px 16px 40px;">
            <div style="background:#f0f9ff;border:1px solid #3b82f6;border-radius:6px;padding:16px 20px;">
              <p style="margin:0 0 8px 0;font-size:14px;color:#1f2937;"><strong>📄 Faktura č. ${invoice.invoiceNumber}:</strong> V příloze tohoto e-mailu najdete PDF fakturu za vaši rezervaci.</p>
              <p style="margin:0;font-size:13px;color:#6b7280;">
                <a href="${pdfDownloadUrl}" style="color:#3b82f6;text-decoration:none;">Zobrazit fakturu online</a>
              </p>
            </div>
          </td>
        </tr>`;
        }
      } catch (error) {
        console.error("Error getting invoice for email:", error);
        invoiceUrlText = `
        <tr>
          <td style="padding:0 40px 16px 40px;">
            <div style="background:#f0f9ff;border:1px solid #3b82f6;border-radius:6px;padding:16px 20px;">
              <p style="margin:0;font-size:14px;color:#1f2937;"><strong>📄 Faktura:</strong> V příloze tohoto e-mailu najdete PDF fakturu za vaši rezervaci.</p>
            </div>
          </td>
        </tr>`;
      }
    }
    htmlString = htmlString.replace("{{invoice_info}}", invoiceUrlText);

    // Send email using Resend
    const resend = createResendClient();

    // Prepare email data
    const emailData: any = {
      from: "BeBrave Studio <info@bebravestudio.cz>",
      to: [userData?.email],
      subject: `Rezervace lekce ${classWithRelations.classType.name} - ${new Date(classWithRelations.date).toLocaleDateString("cs-CZ", { year: "numeric", month: "long", day: "numeric" })}`,
      html: htmlString,
    };

    // Add invoice PDF attachment for all reservations with invoices
    if (reservationId && shouldIncludeInvoice) {
      try {
        // Get invoice for this reservation
        const invoice = await db.query.invoicesTable.findFirst({
          where: eq(invoicesTable.reservationId, reservationId),
          with: {
            reservation: {
              with: {
                class: {
                  with: {
                    classType: true,
                    trainer: true,
                  },
                },
              },
            },
          },
        });

        if (invoice) {
          // Use remote PDF URL for email attachment (only in production)
          const baseUrl = process.env.VERCEL_URL
            ? `https://${process.env.VERCEL_URL}`
            : process.env.NODE_ENV === "development"
              ? "http://localhost:3000"
              : "https://bebravestudio.cz";

          const pdfUrl = generateSecureInvoicePdfUrl(
            baseUrl,
            invoice.id,
            invoice.customerEmail || "",
            invoice.createdAt,
          );
          const fileName = PDFInvoiceService.generateInvoiceFileName(
            invoice.invoiceNumber,
          );

          // Only attach PDF if not using localhost (Resend doesn't support localhost URLs)
          if (!baseUrl.includes("localhost")) {
            emailData.attachments = [
              {
                path: pdfUrl,
                filename: fileName,
              },
            ];

            console.log(`Invoice PDF attached to email via URL: ${pdfUrl}`);
          } else {
            console.log(
              `Skipping PDF attachment in development (localhost not supported by Resend): ${pdfUrl}`,
            );
          }

          // Update email subject to indicate invoice is included (only if PDF is attached)
          if (!baseUrl.includes("localhost")) {
            emailData.subject = `${emailData.subject} + Faktura ${invoice.invoiceNumber}`;
          }
        } else {
          console.log(
            `No invoice found for reservation ${reservationId}, PDF will not be attached`,
          );
        }
      } catch (pdfError) {
        console.error("Error generating PDF for email attachment:", pdfError);
        // Continue sending email without PDF attachment
      }
    }

    console.log("Attempting to send email with data:", {
      to: emailData.to,
      subject: emailData.subject,
      hasAttachments: !!emailData.attachments,
      paymentMethod,
    });

    const result = await resend.emails.send(emailData);

    console.log("Email sent successfully:", result);
  } catch (error) {
    console.error("Error sending confirmation email:", {
      error: error instanceof Error ? error.message : String(error),
      paymentMethod,
      reservationId,
      email: userData?.email,
      fullError: error,
    });
  }
}

// Get all invoices with pagination and filtering
export async function getInvoices(
  page: number = 1,
  limit: number = 20,
  filter?: string,
): Promise<{ invoices: any[]; total: number }> {
  try {
    const offset = (page - 1) * limit;

    const term = filter?.trim();
    const where = term
      ? or(
          sql`strpos(${invoicesTable.invoiceNumber}::text, ${term}) > 0`,
          sql`strpos(lower(${invoicesTable.customerName}), lower(${term})) > 0`,
          sql`strpos(lower(${invoicesTable.customerEmail}), lower(${term})) > 0`,
          inArray(
            invoicesTable.reservationId,
            db
              .select({ id: reservationsTable.id })
              .from(reservationsTable)
              .where(eq(reservationsTable.paymentOperationId, term)),
          ),
        )
      : undefined;
    const invoices = await db.query.invoicesTable.findMany({
      where,
      with: {
        reservation: {
          with: {
            class: {
              with: {
                classType: true,
                trainer: true,
              },
            },
          },
        },
      },
      limit: limit,
      offset: offset,
      orderBy: desc(invoicesTable.createdAt),
    });

    // Get total count for pagination
    const totalResult = await db
      .select({ count: sql`count(*)` })
      .from(invoicesTable)
      .where(where);

    return { invoices, total: Number(totalResult[0].count) };
  } catch (error) {
    console.error("Error fetching invoices:", error);

    return { invoices: [], total: 0 };
  }
}

// Get single invoice by ID
export async function getInvoice(invoiceId: number): Promise<any | null> {
  try {
    const invoice = await db.query.invoicesTable.findFirst({
      where: eq(invoicesTable.id, invoiceId),
      with: {
        reservation: {
          with: {
            class: {
              with: {
                classType: true,
                trainer: true,
              },
            },
          },
        },
      },
    });

    return invoice as any;
  } catch (error) {
    console.error("Error fetching invoice:", error);

    return null;
  }
}

// Update invoice status
export async function updateInvoiceStatus(
  invoiceId: number,
  status: string,
): Promise<boolean> {
  try {
    await db
      .update(invoicesTable)
      .set({
        status: status,
        updatedAt: new Date(),
      })
      .where(eq(invoicesTable.id, invoiceId));

    return true;
  } catch (error) {
    console.error("Error updating invoice status:", error);

    return false;
  }
}

// Cancel reservation payment
/**
 * The customer left Stripe's payment page without paying. Closes the Checkout Session first so it
 * cannot be paid later, then frees the place. Only a card reservation still waiting for its
 * payment can be cancelled this way; one Stripe already took the money for is confirmed instead.
 */
export async function cancelReservationPayment(
  reservationId: number,
  token: string,
): Promise<boolean> {
  try {
    if (!token || !Number.isInteger(reservationId)) return false;
    const reservation = await db.query.reservationsTable.findFirst({
      where: eq(reservationsTable.id, reservationId),
    });
    const sessionId = reservation?.paymentTransactionId;

    if (!sessionId || !isCheckoutSessionId(sessionId)) return false;
    const loaded = await loadCardSession(reservationId, sessionId);

    if (!loaded || loaded.session.metadata?.cancel_token !== token)
      return false;
    const session =
      loaded.session.status === "open"
        ? await expireCheckoutSession(sessionId)
        : loaded.session;

    if (session.payment_status === "paid") {
      await confirmCardPayment(reservationId, session.id);

      return false;
    }
    if (session.status !== "expired") return false;
    if (await closePendingPayment(reservationId, "cancelled")) return true;

    const current = await getReservationWithDetails(reservationId);

    return current?.status === "cancelled";
  } catch (error) {
    console.error("Error cancelling reservation payment:", error);

    return false;
  }
}

// Cancel reservation (staff action - only changes status, not payment status)
export async function cancelReservation(
  reservationId: number,
): Promise<boolean> {
  try {
    await db
      .update(reservationsTable)
      .set({
        status: "cancelled",
        updatedAt: new Date(),
      })
      .where(eq(reservationsTable.id, reservationId));

    return true;
  } catch (error) {
    console.error("Error cancelling reservation:", error);

    return false;
  }
}

interface MonthlyInvoiceSummaryData {
  month: string;
  year: number;
  totalInvoices: number;
  totalAmountWithoutVat: number;
  totalVatAmount: number;
  totalAmountWithVat: number;
  classTypeBreakdown: Array<{
    name: string;
    count: number;
    amountWithoutVat: number;
    vatAmount: number;
    totalAmount: number;
  }>;
  paymentMethodBreakdown: Array<{
    method: string;
    methodLabel: string;
    count: number;
    amountWithoutVat: number;
    vatAmount: number;
    totalAmount: number;
  }>;
  vatBreakdown: Array<{
    rate: number;
    count: number;
    baseAmount: number;
    vatAmount: number;
    totalAmount: number;
  }>;
  previousMonthComparison: {
    invoiceCountChange: number;
    revenueChange: number;
    percentageChange: number;
  };
}

// Generate and send monthly invoice summary email
export async function generateMonthlyInvoiceSummary(
  targetMonth?: Date,
  recipientEmail?: string,
): Promise<MonthlyInvoiceSummaryData | null> {
  try {
    // Use current month - 1 if no target month provided
    const now = new Date();
    const summaryDate =
      targetMonth || new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const startOfMonth = new Date(
      summaryDate.getFullYear(),
      summaryDate.getMonth(),
      1,
    );
    const endOfMonth = new Date(
      summaryDate.getFullYear(),
      summaryDate.getMonth() + 1,
      1,
    ); // First day of next month

    // Previous month for comparison
    const startOfPrevMonth = new Date(
      summaryDate.getFullYear(),
      summaryDate.getMonth() - 1,
      1,
    );
    const endOfPrevMonth = new Date(
      summaryDate.getFullYear(),
      summaryDate.getMonth(),
      1,
    ); // First day of target month

    console.log(
      `Generating invoice summary for ${startOfMonth.toLocaleDateString("cs-CZ", { month: "long", year: "numeric" })}`,
    );
    console.log(
      `Date range: ${startOfMonth.toISOString()} to ${endOfMonth.toISOString()}`,
    );

    // Get all invoices for the target month
    const invoices = await db.query.invoicesTable.findMany({
      where: and(
        gte(invoicesTable.issueDate, startOfMonth),
        lt(invoicesTable.issueDate, endOfMonth),
      ),
      with: {
        reservation: {
          with: {
            class: {
              with: {
                classType: true,
                trainer: true,
              },
            },
          },
        },
      },
      orderBy: desc(invoicesTable.issueDate),
    });

    console.log(
      `Found ${invoices.length} invoices for the month of ${startOfMonth.toLocaleDateString("cs-CZ", { month: "long", year: "numeric" })}`,
    );

    // Get previous month invoices for comparison
    const prevMonthInvoices = await db.query.invoicesTable.findMany({
      where: and(
        gte(invoicesTable.issueDate, startOfPrevMonth),
        lt(invoicesTable.issueDate, endOfPrevMonth),
      ),
    });

    console.log(
      `Found ${prevMonthInvoices.length} invoices for previous month comparison`,
    );

    // Calculate totals
    const totalInvoices = invoices.length;
    const totalAmountWithoutVat = invoices.reduce(
      (sum, inv) => sum + (inv.amount || 0),
      0,
    );
    const totalVatAmount = invoices.reduce(
      (sum, inv) => sum + (inv.vatAmount || 0),
      0,
    );
    const totalAmountWithVat = invoices.reduce(
      (sum, inv) => sum + (inv.totalAmount || 0),
      0,
    );

    // Group by class type
    const classTypeMap = new Map<
      string,
      {
        name: string;
        count: number;
        amountWithoutVat: number;
        vatAmount: number;
        totalAmount: number;
      }
    >();

    invoices.forEach((invoice) => {
      const classTypeName =
        invoice.reservation?.class?.classType?.name || "Neznámý typ lekce";

      if (!classTypeMap.has(classTypeName)) {
        classTypeMap.set(classTypeName, {
          name: classTypeName,
          count: 0,
          amountWithoutVat: 0,
          vatAmount: 0,
          totalAmount: 0,
        });
      }

      const entry = classTypeMap.get(classTypeName)!;

      entry.count++;
      entry.amountWithoutVat += invoice.amount || 0;
      entry.vatAmount += invoice.vatAmount || 0;
      entry.totalAmount += invoice.totalAmount || 0;
    });

    // Group by payment method
    const paymentMethodMap = new Map<
      string,
      {
        method: string;
        methodLabel: string;
        count: number;
        amountWithoutVat: number;
        vatAmount: number;
        totalAmount: number;
      }
    >();

    const paymentMethodLabels: Record<string, string> = {
      credit_card: "Kreditní karta",
      osobne: "Na místě",
      free: "Zdarma",
      on_site: "Na místě",
      qr_payment: "QR platba",
      customer_credit: "Kredit zákazníka",
    };

    invoices.forEach((invoice) => {
      const paymentMethod = invoice.paymentMethod || "osobne";
      const methodLabel = paymentMethodLabels[paymentMethod] || paymentMethod;

      if (!paymentMethodMap.has(paymentMethod)) {
        paymentMethodMap.set(paymentMethod, {
          method: paymentMethod,
          methodLabel,
          count: 0,
          amountWithoutVat: 0,
          vatAmount: 0,
          totalAmount: 0,
        });
      }

      const entry = paymentMethodMap.get(paymentMethod)!;

      entry.count++;
      entry.amountWithoutVat += invoice.amount || 0;
      entry.vatAmount += invoice.vatAmount || 0;
      entry.totalAmount += invoice.totalAmount || 0;
    });

    // Group by VAT rate
    const vatRateMap = new Map<
      number,
      {
        rate: number;
        count: number;
        baseAmount: number;
        vatAmount: number;
        totalAmount: number;
      }
    >();

    invoices.forEach((invoice) => {
      const vatRate = invoice.vatRate || 0;

      if (!vatRateMap.has(vatRate)) {
        vatRateMap.set(vatRate, {
          rate: vatRate,
          count: 0,
          baseAmount: 0,
          vatAmount: 0,
          totalAmount: 0,
        });
      }

      const entry = vatRateMap.get(vatRate)!;

      entry.count++;
      entry.baseAmount += invoice.amount || 0;
      entry.vatAmount += invoice.vatAmount || 0;
      entry.totalAmount += invoice.totalAmount || 0;
    });

    // Calculate previous month comparison
    const prevMonthTotal = prevMonthInvoices.reduce(
      (sum, inv) => sum + (inv.totalAmount || 0),
      0,
    );
    const invoiceCountChange = totalInvoices - prevMonthInvoices.length;
    const revenueChange = totalAmountWithVat - prevMonthTotal;
    const percentageChange =
      prevMonthTotal > 0 ? (revenueChange / prevMonthTotal) * 100 : 0;

    const summaryData: MonthlyInvoiceSummaryData = {
      month: startOfMonth.toLocaleDateString("cs-CZ", { month: "long" }),
      year: startOfMonth.getFullYear(),
      totalInvoices,
      totalAmountWithoutVat,
      totalVatAmount,
      totalAmountWithVat,
      classTypeBreakdown: Array.from(classTypeMap.values()).sort(
        (a, b) => b.totalAmount - a.totalAmount,
      ),
      paymentMethodBreakdown: Array.from(paymentMethodMap.values()).sort(
        (a, b) => b.totalAmount - a.totalAmount,
      ),
      vatBreakdown: Array.from(vatRateMap.values()).sort(
        (a, b) => b.rate - a.rate,
      ),
      previousMonthComparison: {
        invoiceCountChange,
        revenueChange,
        percentageChange,
      },
    };

    return summaryData;
  } catch (error) {
    console.error("Error generating monthly invoice summary:", error);

    return null;
  }
}

// Send monthly invoice summary email
export async function sendMonthlyInvoiceSummaryEmail(
  targetMonth?: Date,
  recipientEmail?: string,
): Promise<boolean> {
  try {
    // Determine recipient email based on environment
    let finalRecipientEmail = recipientEmail;

    const summaryData = await generateMonthlyInvoiceSummary(targetMonth);

    if (!summaryData) {
      console.error("Failed to generate monthly invoice summary data");

      return false;
    }

    // Generate PDF attachment
    console.log("Generating PDF attachment...");
    const pdfBufferBase64 =
      await PDFMonthlySummaryService.generatePDF(summaryData);
    const pdfFileName = PDFMonthlySummaryService.generatePDFFileName(
      summaryData.month,
      summaryData.year,
    );

    // Format values for simple email template
    const formatCurrency = (amountInCents: number): string => {
      return (amountInCents / 100).toLocaleString("cs-CZ", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    };

    const formatPercentage = (value: number): string => {
      const sign = value > 0 ? "+" : "";

      return `${sign}${value.toFixed(1)}%`;
    };

    // Determine color for percentage change
    const percentageChangeColor =
      summaryData.previousMonthComparison.percentageChange > 0
        ? "color:#16a34a;"
        : summaryData.previousMonthComparison.percentageChange < 0
          ? "color:#dc2626;"
          : "";

    // Replace placeholders in simple email template
    let emailHtml = monthlyInvoiceSummaryEmail
      .replace(/{{month_year}}/g, `${summaryData.month} ${summaryData.year}`)
      .replace(/{{total_invoices}}/g, summaryData.totalInvoices.toString())
      .replace(
        /{{total_amount_with_vat}}/g,
        formatCurrency(summaryData.totalAmountWithVat),
      )
      .replace(
        /{{percentage_change}}/g,
        formatPercentage(summaryData.previousMonthComparison.percentageChange),
      )
      .replace(/{{percentage_change_color}}/g, percentageChangeColor)
      .replace(/{{generation_date}}/g, new Date().toLocaleDateString("cs-CZ"));

    // Send email using Resend with PDF attachment
    const resend = createResendClient();

    const result = await resend.emails.send({
      from: "BeBrave Studio <info@bebravestudio.cz>",
      to: [finalRecipientEmail || "nevlud3@gmail.com"],
      subject: `Měsíční přehled faktur - ${summaryData.month} ${summaryData.year}`,
      html: emailHtml,
      attachments: [
        {
          filename: pdfFileName,
          content: pdfBufferBase64,
        },
      ],
    });

    console.log("Monthly invoice summary email sent successfully:", result);

    return true;
  } catch (error) {
    console.error("Error sending monthly invoice summary email:", error);

    return false;
  }
}

export type VoucherValidationResult = {
  valid: boolean;
  error?: string;
  voucher?: Voucher;
};

export async function generateVouchers(
  count: number,
  classTypeId: number | null,
  validFrom: Date,
  validUntil: Date,
): Promise<Voucher[]> {
  try {
    const existingCodes = new Set<string>();
    const existingVouchers = await db.query.vouchersTable.findMany({
      columns: { code: true },
    });

    existingVouchers.forEach((v) => existingCodes.add(v.code));

    const codes = generateUniqueVoucherCodes(count, existingCodes);

    const vouchers = await db
      .insert(vouchersTable)
      .values(
        codes.map((code) => ({
          code,
          classTypeId,
          validFrom,
          validUntil,
          status: "available",
        })),
      )
      .returning();

    return vouchers;
  } catch (error) {
    console.error("Error generating vouchers:", error);
    throw new Error("Nepodařilo se vygenerovat vouchery");
  }
}

export async function validateVoucherCode(
  code: string,
  classTypeId: number,
): Promise<VoucherValidationResult> {
  try {
    const normalizedCode = normalizeVoucherCode(code);

    if (!isValidVoucherCodeFormat(normalizedCode)) {
      return { valid: false, error: "Neplatný formát kódu voucheru" };
    }

    const voucher = await db.query.vouchersTable.findFirst({
      where: eq(vouchersTable.code, normalizedCode),
    });

    if (!voucher) {
      return { valid: false, error: "Voucher nenalezen" };
    }

    if (voucher.status !== "available") {
      return { valid: false, error: "Voucher již byl použit" };
    }

    const now = new Date();

    if (new Date(voucher.validFrom) > now) {
      return { valid: false, error: "Voucher ještě není platný" };
    }

    if (new Date(voucher.validUntil) < now) {
      return { valid: false, error: "Voucher již vypršel" };
    }

    if (voucher.classTypeId !== null && voucher.classTypeId !== classTypeId) {
      return {
        valid: false,
        error: "Voucher nelze použít pro tento typ lekce",
      };
    }

    const classType = await db.query.classTypesTable.findFirst({
      where: eq(classTypesTable.id, classTypeId),
    });

    if (!classType?.isVoucherEligible) {
      return {
        valid: false,
        error: "Vouchery nelze použít pro tento typ lekce",
      };
    }

    return { valid: true, voucher };
  } catch (error) {
    console.error("Error validating voucher:", error);

    return { valid: false, error: "Chyba při ověřování voucheru" };
  }
}

export async function markVoucherRedeemedInSlevomat(
  voucherId: number,
): Promise<boolean> {
  try {
    const voucher = await db.query.vouchersTable.findFirst({
      where: eq(vouchersTable.id, voucherId),
    });

    if (!voucher || voucher.status !== "used" || voucher.slevomatRedeemedAt) {
      return false;
    }

    await db
      .update(vouchersTable)
      .set({
        slevomatRedeemedAt: new Date(),
      })
      .where(
        and(eq(vouchersTable.id, voucherId), eq(vouchersTable.status, "used")),
      );

    return true;
  } catch (error) {
    console.error("Error marking voucher as redeemed in Slevomat:", error);

    return false;
  }
}

export async function getVouchers(filters?: {
  status?: string;
  classTypeId?: number;
}): Promise<(Voucher & { classType?: ClassType })[]> {
  try {
    const vouchers = await db.query.vouchersTable.findMany({
      where: filters?.status
        ? eq(vouchersTable.status, filters.status)
        : undefined,
      with: {
        classType: true,
        reservation: {
          with: {
            class: {
              with: {
                classType: true,
              },
            },
          },
        },
      },
      orderBy: [desc(vouchersTable.createdAt)],
    });

    return vouchers as (Voucher & { classType?: ClassType })[];
  } catch (error) {
    console.error("Error fetching vouchers:", error);

    return [];
  }
}

export async function getVoucherStats(): Promise<{
  total: number;
  available: number;
  used: number;
  expired: number;
}> {
  try {
    const all = await db.query.vouchersTable.findMany();

    const now = new Date();
    const stats = {
      total: all.length,
      available: all.filter(
        (v) => v.status === "available" && new Date(v.validUntil) >= now,
      ).length,
      used: all.filter((v) => v.status === "used").length,
      expired: all.filter(
        (v) => v.status === "available" && new Date(v.validUntil) < now,
      ).length,
    };

    return stats;
  } catch (error) {
    console.error("Error fetching voucher stats:", error);

    return { total: 0, available: 0, used: 0, expired: 0 };
  }
}

export async function updateClassTypesVoucherEligibility(
  ineligibleClassTypeIds: number[],
): Promise<void> {
  try {
    await db.update(classTypesTable).set({
      isVoucherEligible: sql`CASE WHEN ${classTypesTable.id} = ANY(${ineligibleClassTypeIds}) THEN false ELSE true END`,
    });
  } catch (error) {
    console.error("Error updating class types voucher eligibility:", error);
    throw new Error("Nepodařilo se aktualizovat nastavení voucherů");
  }
}

export async function sendStripePayoutReport(
  body: string,
  signature: string | null,
): Promise<"ignored" | "already_sent" | "sent"> {
  if (
    !verifyStripeSignature(body, signature, process.env.STRIPE_WEBHOOK_SECRET)
  ) {
    throw new Error("Invalid Stripe signature");
  }
  const event = JSON.parse(body);
  const id = event.data?.object?.id;

  if (
    !["payout.paid", "payout.reconciliation_completed"].includes(event.type) ||
    event.livemode !== true ||
    event.account ||
    typeof id !== "string" ||
    !/^po_[A-Za-z0-9]+$/.test(id)
  ) {
    return "ignored";
  }

  const payout = await getStripePayout(id);

  if (
    payout.id !== id ||
    !payout.livemode ||
    !payout.automatic ||
    payout.status !== "paid" ||
    payout.reconciliation_status !== "completed"
  ) {
    return "ignored";
  }

  const sent = await db.query.stripePayoutReportsTable.findFirst({
    where: eq(stripePayoutReportsTable.payoutId, id),
  });

  if (sent) return "already_sent";
  const items = await getPayoutTransactions(payout);
  const ids = Array.from(
    new Set(
      items
        .map(paymentIdForTransaction)
        .filter((value): value is string => !!value),
    ),
  );
  const matches = await db
    .select({
      paymentId: reservationsTable.paymentOperationId,
      invoiceNumber: invoicesTable.invoiceNumber,
    })
    .from(reservationsTable)
    .innerJoin(
      invoicesTable,
      eq(invoicesTable.reservationId, reservationsTable.id),
    )
    .where(inArray(reservationsTable.paymentOperationId, ids));
  const invoices = new Map<string, number>();

  for (const match of matches) {
    if (!match.paymentId) continue;
    if (invoices.has(match.paymentId))
      throw new Error("Ambiguous invoice for Stripe payment");
    invoices.set(match.paymentId, match.invoiceNumber);
  }

  return db.transaction(async (tx) => {
    const claimed = await tx
      .insert(stripePayoutReportsTable)
      .values({ payoutId: id, emailId: "" })
      .onConflictDoNothing()
      .returning();

    if (!claimed.length) return "already_sent" as const;
    const emailId = await emailPayoutReport(payout, items, invoices);

    await tx
      .update(stripePayoutReportsTable)
      .set({ emailId })
      .where(eq(stripePayoutReportsTable.payoutId, id));

    return "sent" as const;
  });
}
