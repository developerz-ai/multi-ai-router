import { USAGE_OUTCOME_SUCCESS } from "@multi-ai-router/core"
import { type SQL, sql } from "drizzle-orm"
import { usageAttemptDailyV2, usageRequestDailyV2 } from "../schema/usage-aggregate-v2"
import { usageHistoryState } from "../schema/usage-history-state"
import { usageRecords } from "../schema/usage-records"
import { usageRequestTerminals } from "../schema/usage-request-terminals"

/** The measures of a usage fact, named as the day counters name them. */
export const historyMeasures = [
  "requests",
  "attempts",
  "errors",
  "tokens_in",
  "tokens_out",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost_metered",
  "cost_notional",
  "unpriced_attempts",
] as const

/**
 * The two kinds of usage row: where each is stored, when it happened, the day counters it adds to,
 * and `facts`, what one row counts as. `facts` is the only statement of that rule: admission sums
 * it into the counters and a part-day read sums it from the rows, so the two cannot disagree.
 */
export const usageRowKinds = {
  attempt: {
    rows: usageRecords,
    id: usageRecords.id,
    at: usageRecords.createdAt,
    counters: usageAttemptDailyV2,
    measures: historyMeasures,
    unpriced: sql`unpriced_attempts`,
    // Unpriced needs tokens: a refusal that never reached pricing is not spend nobody can see.
    facts: (from: SQL) => sql`select created_at as event_at, api_key_id, account_id, pool_id, model,
      0 as requests, 1 as attempts, (outcome <> ${USAGE_OUTCOME_SUCCESS})::int as errors,
      coalesce(tokens_in, 0) as tokens_in, coalesce(tokens_out, 0) as tokens_out,
      coalesce(cache_read_tokens, 0) as cache_read_tokens, coalesce(cache_write_tokens, 0) as cache_write_tokens,
      case when cost_basis = 'metered' then coalesce(cost_estimate, 0) else 0 end as cost_metered,
      case when cost_basis = 'notional' then coalesce(cost_estimate, 0) else 0 end as cost_notional,
      (cost_basis = 'unknown' and coalesce(greatest(tokens_in, tokens_out), 0) > 0)::int as unpriced_attempts
      from ${from}`,
  },
  terminal: {
    rows: usageRequestTerminals,
    id: usageRequestTerminals.correlationId,
    at: usageRequestTerminals.settledAt,
    counters: usageRequestDailyV2,
    // Request rows carry no cost, so their counters have no unpriced column.
    measures: historyMeasures.slice(0, 9),
    unpriced: sql`null::bigint as unpriced_attempts`,
    facts: (from: SQL) => sql`select settled_at as event_at, api_key_id, account_id, pool_id, model,
      1 as requests, 0 as attempts, 0 as errors, 0 as tokens_in, 0 as tokens_out,
      0 as cache_read_tokens, 0 as cache_write_tokens, 0 as cost_metered, 0 as cost_notional,
      null::int as unpriced_attempts from ${from}`,
  },
}

/** `YYYY-MM-DD` in UTC, the day a usage row is counted on. */
export const utcDay = (at: Date | number) => new Date(at).toISOString().slice(0, 10)

/** The first day whose usage rows are all still stored (`usage_history_state.raw_before_day`). */
export const rawBeforeDaySql = () =>
  sql`coalesce((select raw_before_day from ${usageHistoryState} where id = 'v2'), '-infinity'::date)`

/**
 * The first fully measured day of the unpriced measure, as a SQL date expression. `infinity` when
 * the state has no `unpriced_since` (never migrated): every day then reads as before measurement,
 * so the measure reports null rather than inventing coverage.
 */
export const unpricedSinceSql = () =>
  sql`coalesce((select unpriced_since from ${usageHistoryState} where id = 'v2'), 'infinity'::date)`
