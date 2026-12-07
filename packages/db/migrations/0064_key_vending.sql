-- `IF NOT EXISTS` added by hand throughout, so replaying this file over a schema that has it is a no-op.
-- Key vending (docs/plans/2026/12/06/101-key-vending): the `generic-key` provider, its leases, and
-- the two tasks that sweep leases and probe exhausted accounts' balances. Each enum value is its own
-- statement: a new enum value cannot be used in the transaction block that adds it.
ALTER TYPE "public"."provider_id" ADD VALUE IF NOT EXISTS 'generic-key';--> statement-breakpoint
ALTER TYPE "public"."scheduled_task" ADD VALUE IF NOT EXISTS 'lease_sweep';--> statement-breakpoint
ALTER TYPE "public"."scheduled_task" ADD VALUE IF NOT EXISTS 'vend_refill';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "key_leases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pool_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"router_key_id" uuid NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"reported_state" text,
	"reported_at" timestamp with time zone,
	"detail" text
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "vend_profile" jsonb;--> statement-breakpoint
ALTER TABLE "key_leases" DROP CONSTRAINT IF EXISTS "key_leases_pool_id_pools_id_fk";--> statement-breakpoint
ALTER TABLE "key_leases" ADD CONSTRAINT "key_leases_pool_id_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."pools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_leases" DROP CONSTRAINT IF EXISTS "key_leases_account_id_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "key_leases" ADD CONSTRAINT "key_leases_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_leases" DROP CONSTRAINT IF EXISTS "key_leases_router_key_id_api_keys_id_fk";--> statement-breakpoint
ALTER TABLE "key_leases" ADD CONSTRAINT "key_leases_router_key_id_api_keys_id_fk" FOREIGN KEY ("router_key_id") REFERENCES "public"."api_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "key_leases_active_account_idx" ON "key_leases" USING btree ("account_id") WHERE "key_leases"."released_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "key_leases_pool_issued_idx" ON "key_leases" USING btree ("pool_id","issued_at" DESC NULLS LAST);
