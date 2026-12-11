ALTER TYPE "public"."scheduled_task" ADD VALUE IF NOT EXISTS 'openrouter_price_refresh';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "openrouter_model_prices" (
	"model_id" text PRIMARY KEY NOT NULL,
	"prompt_per_mtok" numeric(18, 9),
	"completion_per_mtok" numeric(18, 9),
	"fetched_at" timestamp with time zone NOT NULL
);
