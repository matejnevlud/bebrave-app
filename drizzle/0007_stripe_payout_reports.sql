CREATE TABLE "stripe_payout_reports" (
	"payoutId" varchar(255) PRIMARY KEY NOT NULL,
	"emailId" varchar(255) NOT NULL,
	"sentAt" timestamp DEFAULT now() NOT NULL
);
