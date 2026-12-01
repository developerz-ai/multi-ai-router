-- `IF NOT EXISTS` added by hand, so replaying this file over a schema that has it is a no-op.
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "auto_add_models" boolean DEFAULT true NOT NULL;
