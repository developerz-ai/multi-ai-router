ALTER TABLE "account_replica_leases" ADD COLUMN IF NOT EXISTS "handoff_seen" uuid[] DEFAULT '{}'::uuid[] NOT NULL;
