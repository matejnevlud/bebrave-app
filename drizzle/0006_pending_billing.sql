CREATE TABLE "pending_billing" (
	"reservationId" integer PRIMARY KEY NOT NULL,
	"address" varchar(500) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pending_billing" ADD CONSTRAINT "pending_billing_reservationId_reservations_id_fk" FOREIGN KEY ("reservationId") REFERENCES "public"."reservations"("id") ON DELETE cascade ON UPDATE no action;