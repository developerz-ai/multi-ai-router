-- IF NOT EXISTS keeps a restore replayed over a newer schema a no-op.
ALTER TABLE "account_replica_leases" ADD COLUMN IF NOT EXISTS "handoff_owner" uuid;--> statement-breakpoint
ALTER TABLE "account_replica_leases" ADD COLUMN IF NOT EXISTS "handoff_requested_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_replica_leases_handoff_idx" ON "account_replica_leases" USING btree ("handoff_requested_at");