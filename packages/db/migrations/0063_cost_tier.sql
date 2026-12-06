-- `IF NOT EXISTS` added by hand throughout, so replaying this file over a schema that has it is a no-op.
-- The `cost-tier` pool policy (developerz.ai plan 101, 25-auto-model-routing G1/G2): a `free` billing
-- class, the policy itself, and the per-pool opt-in that lets free members serve a named model.
ALTER TYPE "public"."account_billing" ADD VALUE IF NOT EXISTS 'free';--> statement-breakpoint
ALTER TYPE "public"."routing_policy" ADD VALUE IF NOT EXISTS 'cost-tier';--> statement-breakpoint
ALTER TABLE "pools" ADD COLUMN IF NOT EXISTS "free_tail" boolean DEFAULT false NOT NULL;
