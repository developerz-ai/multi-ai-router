ALTER TABLE "scheduled_task_runs" ADD COLUMN IF NOT EXISTS "run_sequence" bigint GENERATED ALWAYS AS IDENTITY;
