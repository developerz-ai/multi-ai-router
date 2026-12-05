-- `IF NOT EXISTS` added by hand throughout, so replaying this file over a schema that has it is a no-op.
-- Its own statement: a new enum value cannot be used in the transaction block that adds it.
ALTER TYPE "public"."scheduled_task" ADD VALUE IF NOT EXISTS 'balance_read';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "account_balances" (
	"account_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"available" double precision NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "account_balances_account_id_currency_pk" PRIMARY KEY("account_id","currency"),
	CONSTRAINT "account_balances_currency_nonempty" CHECK (length("account_balances"."currency") > 0)
);
--> statement-breakpoint
ALTER TABLE "account_balances" DROP CONSTRAINT IF EXISTS "account_balances_account_id_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "account_balances" ADD CONSTRAINT "account_balances_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;
