-- `IF NOT EXISTS` added by hand, so replaying this file over a schema that has it is a no-op.
-- A spend_limit window's cap in US dollars (OpenRouter's per-key `limit`), NULL for every other window.
ALTER TABLE "quota_windows" ADD COLUMN IF NOT EXISTS "limit_usd" double precision;
