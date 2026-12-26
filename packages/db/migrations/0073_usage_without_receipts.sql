-- Usage without receipts. Each request also wrote one ~650-byte receipt per usage row into
-- "usage_contributions", kept as long as the day counters: over half of a production database. A raw
-- row's own primary key does their job (docs/idea/08-observability.md#usage-is-counted-once), so the
-- table is emptied here. "usage_daily", the sealed counters from before 2.16, moves into
-- "usage_attempt_daily_v2", basis 'legacy', so history has one home.
--
-- previous release: 2.103.0 still writes a receipt with every flush, so it keeps both tables, empty,
-- and every column. It counts live usage as before, and adds to the counters only what its receipt
-- insert returns. The triggers at the end therefore keep it right, beside this release and after a
-- rollback: the database skips a receipt for a row that is or may be counted already, and whatever
-- 2.103.0's own retention deletes moves "raw_before_day". The next release drops both tables, the
-- triggers and their functions, and the columns that are no longer in src/schema.
--
-- Locks: ACCESS EXCLUSIVE on the four tables until the upgrade commits, "usage_history_state" first,
-- the order every usage write takes them in. TRUNCATE frees the files without reading them, and the
-- only rows read are the raw ones above the banked watermark and those of the oldest day, so nothing
-- here grows with the tables. A database with no watermark (any upgrade from before 2.40) reads its raw
-- rows once.
DO $$
DECLARE
  state record;
  first_attempt date;
  first_terminal date;
  first_receipted date;
BEGIN
  -- A restore replayed over a newer database: the rows are counted, and must not be counted again.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'usage_history_state' AND column_name = 'raw_before_day') THEN
    RETURN;
  END IF;
  ALTER TABLE usage_history_state ADD COLUMN IF NOT EXISTS raw_before_day date;
  LOCK TABLE usage_records, usage_request_terminals, usage_contributions, usage_daily IN ACCESS EXCLUSIVE MODE;
  SELECT * INTO state FROM usage_history_state WHERE id = 'v2';

  -- Raw attempts nothing has counted yet: those of a pre-2.16 writer that the hourly adoption had not
  -- reached. One with no ingestion time on a day "usage_daily" holds was counted there.
  INSERT INTO usage_attempt_daily_v2 AS d (day, api_key_id, account_id, pool_id, model, basis,
    attempts, errors, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
    cost_metered, cost_notional, unpriced_attempts)
  SELECT (r.created_at AT TIME ZONE 'UTC')::date, r.api_key_id, r.account_id, r.pool_id, r.model, 'legacy',
    count(*), count(*) FILTER (WHERE r.outcome <> 'success'),
    coalesce(sum(r.tokens_in), 0), coalesce(sum(r.tokens_out), 0),
    coalesce(sum(r.cache_read_tokens), 0), coalesce(sum(r.cache_write_tokens), 0),
    coalesce(sum(r.cost_estimate) FILTER (WHERE r.cost_basis = 'metered'), 0),
    coalesce(sum(r.cost_estimate) FILTER (WHERE r.cost_basis = 'notional'), 0),
    count(*) FILTER (WHERE r.cost_basis = 'unknown' AND greatest(r.tokens_in, r.tokens_out) > 0)
  FROM usage_records r
  WHERE r.created_at >= coalesce(state.banked_through_at, '-infinity')
    AND (state.banked_through_id IS NULL OR (r.created_at, r.id) > (state.banked_through_at, state.banked_through_id))
    AND (r.created_at AT TIME ZONE 'UTC')::date >= coalesce(state.retention_before_day, '-infinity')
    AND (r.ingested_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM usage_daily b WHERE b.day = (r.created_at AT TIME ZONE 'UTC')::date))
    AND NOT EXISTS (SELECT 1 FROM usage_contributions c
      WHERE c.kind = 'attempt' AND c.id = r.id AND c.source <> 'legacy_pending')
  GROUP BY 1, 2, 3, 4, 5
  ON CONFLICT (day, api_key_id, account_id, pool_id, model, basis) DO UPDATE SET
    attempts = d.attempts + excluded.attempts,
    errors = d.errors + excluded.errors,
    tokens_in = d.tokens_in + excluded.tokens_in,
    tokens_out = d.tokens_out + excluded.tokens_out,
    cache_read_tokens = d.cache_read_tokens + excluded.cache_read_tokens,
    cache_write_tokens = d.cache_write_tokens + excluded.cache_write_tokens,
    cost_metered = d.cost_metered + excluded.cost_metered,
    cost_notional = d.cost_notional + excluded.cost_notional,
    unpriced_attempts = coalesce(d.unpriced_attempts, 0) + excluded.unpriced_attempts;

  -- Days below the old history horizon were hidden from reads while they waited for the janitor.
  DELETE FROM usage_attempt_daily_v2 WHERE day < state.retention_before_day;
  DELETE FROM usage_request_daily_v2 WHERE day < state.retention_before_day;

  -- Moved, not copied: one statement deletes each pre-2.16 day and adds it. Those days never
  -- measured unpriced attempts, so that column stays as it is.
  ALTER TABLE usage_daily DISABLE TRIGGER usage_history_baseline_seal;
  WITH moved AS (DELETE FROM usage_daily RETURNING *)
  INSERT INTO usage_attempt_daily_v2 AS d (day, api_key_id, account_id, pool_id, model, basis,
    requests, attempts, errors, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
    cost_metered, cost_notional)
  SELECT day, api_key_id, account_id, pool_id, model, 'legacy',
    requests, attempts, errors, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
    cost_metered, cost_notional
  FROM moved WHERE day >= coalesce(state.retention_before_day, '-infinity')
  ON CONFLICT (day, api_key_id, account_id, pool_id, model, basis) DO UPDATE SET
    requests = d.requests + excluded.requests,
    attempts = d.attempts + excluded.attempts,
    errors = d.errors + excluded.errors,
    tokens_in = d.tokens_in + excluded.tokens_in,
    tokens_out = d.tokens_out + excluded.tokens_out,
    cache_read_tokens = d.cache_read_tokens + excluded.cache_read_tokens,
    cache_write_tokens = d.cache_write_tokens + excluded.cache_write_tokens,
    cost_metered = d.cost_metered + excluded.cost_metered,
    cost_notional = d.cost_notional + excluded.cost_notional;
  ALTER TABLE usage_daily ENABLE TRIGGER usage_history_baseline_seal;

  -- The first day whose raw rows are all still here; NULL when none was ever deleted. Never later than
  -- today, whatever was deleted by hand: an event of a day before this one is refused.
  --
  -- By counters, for any release: retention deletes oldest first, so a counted day before the oldest
  -- row has none left, and the oldest row's own day has lost some when it counted more than it holds.
  -- By receipts, for attempts since 2.16, whose retention left a row without one where it was: every
  -- receipt before the oldest row that has one names a row that is gone, and so may one of that day.
  -- Request rows went by age alone. The scan for that row starts at the first receipt, so old rows
  -- still waiting for theirs are not read.
  -- Both stop at the oldest such row, so they need one thing to hold: nothing is delivered for the first
  -- time after its own day was purged. The writer's queue is in memory only and stamps a row when its
  -- request starts, so a row is late by the length of a request and an outage, not by a retention
  -- window: one hour at most over 3.4 M production rows. Comparing every later day instead would trust
  -- any day whose counters disagree with its rows, and a day named here loses its rows to the next
  -- retention run.
  SELECT coalesce((min(created_at) AT TIME ZONE 'UTC')::date, 'infinity') INTO first_attempt FROM usage_records;
  SELECT coalesce((min(settled_at) AT TIME ZONE 'UTC')::date, 'infinity') INTO first_terminal FROM usage_request_terminals;
  SELECT coalesce(((SELECT r.created_at FROM usage_records r
    WHERE r.created_at >= (SELECT min(day) FROM usage_contributions WHERE kind = 'attempt')::timestamp AT TIME ZONE 'UTC'
      AND EXISTS (SELECT 1 FROM usage_contributions c WHERE c.kind = 'attempt' AND c.id = r.id AND c.source <> 'legacy_pending')
    ORDER BY r.created_at LIMIT 1) AT TIME ZONE 'UTC')::date, 'infinity') INTO first_receipted;
  UPDATE usage_history_state SET raw_before_day = least(horizon.day, (now() AT TIME ZONE 'UTC')::date)
  FROM (SELECT greatest(state.retention_before_day,
    (SELECT max(day) + 1 FROM usage_attempt_daily_v2 WHERE day < first_attempt),
    (SELECT max(day) + 1 FROM usage_request_daily_v2 WHERE day < first_terminal),
    (SELECT first_attempt + 1 FROM usage_attempt_daily_v2 WHERE day = first_attempt HAVING sum(attempts) >
      (SELECT count(*) FROM usage_records WHERE created_at < (first_attempt + 1)::timestamp AT TIME ZONE 'UTC')),
    (SELECT first_terminal + 1 FROM usage_request_daily_v2 WHERE day = first_terminal HAVING sum(requests) >
      (SELECT count(*) FROM usage_request_terminals WHERE settled_at < (first_terminal + 1)::timestamp AT TIME ZONE 'UTC')),
    (SELECT max(day) + 1 FROM usage_contributions
      WHERE kind = 'attempt' AND source <> 'legacy_pending' AND day < first_receipted),
    (SELECT first_receipted + 1 WHERE EXISTS (SELECT 1 FROM usage_contributions c
      WHERE c.kind = 'attempt' AND c.day = first_receipted AND NOT EXISTS (SELECT 1 FROM usage_records r
        WHERE r.id = c.id AND r.created_at < (first_receipted + 1)::timestamp AT TIME ZONE 'UTC')))) AS day) horizon
  WHERE id = 'v2' AND horizon.day IS NOT NULL;

  TRUNCATE usage_contributions;
END;
$$;--> statement-breakpoint
-- Raw rows were kept from deletion until they had a receipt. A row is counted when it is written now.
DROP TRIGGER IF EXISTS usage_history_raw_delete_guard ON "usage_records";--> statement-breakpoint
DROP FUNCTION IF EXISTS usage_history_guard_raw_delete();--> statement-breakpoint
CREATE OR REPLACE FUNCTION usage_receipts_skip() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Not 'live': a row 2.103.0 found stored and took for uncounted. Of a day whose rows are gone: one
  -- that may have been counted before they went. A first delivery looks the same and is skipped too,
  -- on purpose: it is as old as raw retention, and raising would lose the live rows of its batch.
  IF NEW.source <> 'live' OR EXISTS (SELECT 1 FROM usage_history_state WHERE id = 'v2' AND NEW.day < raw_before_day) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_receipts_skip BEFORE INSERT ON "usage_contributions"
FOR EACH ROW EXECUTE FUNCTION usage_receipts_skip();--> statement-breakpoint
-- Every delete moves "raw_before_day" past the last day it touched, in its own transaction. This
-- release moves it before it deletes and never deletes beyond it, so for it the trigger writes nothing.
CREATE OR REPLACE FUNCTION usage_horizon_follow() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  horizon date;
BEGIN
  EXECUTE format('SELECT max((%s)::date) + 1 FROM gone', TG_ARGV[0]) INTO horizon;
  -- NULL when nothing was deleted. Never later than today, whatever was deleted by hand.
  IF horizon IS NOT NULL THEN
    horizon := least(horizon, (now() AT TIME ZONE 'UTC')::date);
    UPDATE usage_history_state SET raw_before_day = horizon
    WHERE id = 'v2' AND horizon > coalesce(raw_before_day, '-infinity');
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_horizon_follow AFTER DELETE ON "usage_records" REFERENCING OLD TABLE AS gone
FOR EACH STATEMENT EXECUTE FUNCTION usage_horizon_follow('created_at AT TIME ZONE ''UTC''');--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_horizon_follow AFTER DELETE ON "usage_request_terminals" REFERENCING OLD TABLE AS gone
FOR EACH STATEMENT EXECUTE FUNCTION usage_horizon_follow('settled_at AT TIME ZONE ''UTC''');--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_horizon_follow AFTER DELETE ON "usage_attempt_daily_v2" REFERENCING OLD TABLE AS gone
FOR EACH STATEMENT EXECUTE FUNCTION usage_horizon_follow('day');--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_horizon_follow AFTER DELETE ON "usage_request_daily_v2" REFERENCING OLD TABLE AS gone
FOR EACH STATEMENT EXECUTE FUNCTION usage_horizon_follow('day');
