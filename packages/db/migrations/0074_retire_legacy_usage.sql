-- Retire the compatibility schema after 0073 moved sole-copy totals into v2 counters.
-- previous release: 2.104.0 admits by raw primary keys, reads raw rows and v2 counters,
-- and moves raw_before_day explicitly during retention. It no longer uses these objects.
-- 2.103.0 is not supported on this schema. Pin 2.104.0 when rolling back.
-- Remove dependent triggers before functions and tables, without CASCADE. Every DROP is
-- replay-safe; active counters, raw rows and raw_before_day are untouched.
DROP TRIGGER IF EXISTS usage_horizon_follow ON "usage_records";--> statement-breakpoint
DROP TRIGGER IF EXISTS usage_horizon_follow ON "usage_request_terminals";--> statement-breakpoint
DROP TRIGGER IF EXISTS usage_horizon_follow ON "usage_attempt_daily_v2";--> statement-breakpoint
DROP TRIGGER IF EXISTS usage_horizon_follow ON "usage_request_daily_v2";--> statement-breakpoint
DROP FUNCTION IF EXISTS usage_horizon_follow();--> statement-breakpoint
DROP TABLE IF EXISTS "usage_contributions";--> statement-breakpoint
DROP TABLE IF EXISTS "usage_daily";--> statement-breakpoint
DROP FUNCTION IF EXISTS usage_receipts_skip();--> statement-breakpoint
DROP FUNCTION IF EXISTS usage_history_seal_baseline();--> statement-breakpoint
ALTER TABLE "usage_history_state" DROP COLUMN IF EXISTS "revision",
  DROP COLUMN IF EXISTS "retention_before_day",
  DROP COLUMN IF EXISTS "banked_through_at", DROP COLUMN IF EXISTS "banked_through_id";--> statement-breakpoint
ALTER TABLE "usage_records" DROP COLUMN IF EXISTS "ingested_at";--> statement-breakpoint
ALTER TABLE "usage_request_terminals" DROP COLUMN IF EXISTS "ingested_at";
