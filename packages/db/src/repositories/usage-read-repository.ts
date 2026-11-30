import { type AnyColumn, and, countDistinct, gte, lt, type SQL, sql } from "drizzle-orm"
import type { Database } from "../client"
import { USAGE_OUTCOME_SUCCESS, type UsageOutcome } from "../schema/enums"
import { usageRecords } from "../schema/usage-records"

import { attributedRaw, isAttributionDimension } from "./usage-attribution"
import { dimensionIdType, filterConditions, groupIdsMatch } from "./usage-filter"
import { readGroupLatency } from "./usage-group-latency"
import type {
  UsageDimension,
  UsageFilter,
  UsageKeyAttribution,
  UsageRawTotals,
  UsageReadRepository,
  UsageWindow,
} from "./usage-read-types"
import { createTokensSince } from "./usage-tokens-since"

export type { UsageGroupIds, UsageGroupLatencies } from "./usage-group-latency"
export type { UsageGroupSeries } from "./usage-history-group-series"
export * from "./usage-read-types"

/** The one outcome the summary splits by hour: a spent rate-limit window (`429`). */
const QUOTA_EXHAUSTED = "quota_exhausted" satisfies UsageOutcome

const DIMENSION_COLUMNS = {
  apiKeyId: usageRecords.apiKeyId,
  accountId: usageRecords.accountId,
  poolId: usageRecords.poolId,
  model: usageRecords.model,
} as const

/**
 * Failed attempts, as one shared fragment: the totals/breakdown aggregates, the series, and the
 * daily rollup (`usage-daily-repository.ts`) all count "not success", and one spelling keeps the
 * three from drifting apart. `outcome` is a plain text column — its values are typed in
 * TypeScript, not as a Postgres enum — so the constant crosses as an ordinary string parameter;
 * the `::text` cast follows the raw-fragment convention (`usage-daily-repository.ts` documents
 * it), where no column encoder applies and the parameter's type is otherwise left to inference.
 */
export function errorAttempts() {
  return sql<number>`count(*) filter (where ${usageRecords.outcome} <> ${USAGE_OUTCOME_SUCCESS}::text)::float8`
}

/** A window's token total. `float8` for the reason given beside `aggregates` below. */
function tokenSum(column: AnyColumn) {
  return sql<number>`coalesce(sum(${column}), 0)::float8`
}

export function createUsageReadRepository(db: Database): UsageReadRepository {
  // The filter is applied inside the `created_at` range and nowhere else: the raw key and account
  // indexes were dropped (migration 0015), so a filter-only scan would read the whole table. Raw
  // panes therefore filter the same window the history facts do, and totals and outcomes agree.
  const inWindow = (window: UsageWindow, filter: UsageFilter) =>
    and(
      gte(usageRecords.createdAt, window.from),
      lt(usageRecords.createdAt, window.to),
      ...filterConditions(filter, {
        apiKeyId: sql`${usageRecords.apiKeyId}`,
        accountId: sql`${usageRecords.accountId}`,
        poolId: sql`${usageRecords.poolId}`,
        model: sql`${usageRecords.model}`,
      }),
    )

  // `count(distinct correlation_id)` for requests, `count(*)` for attempts — see the note above.
  //
  // Token sums are `float8`, never `::int`: a busy week of cache reads crosses 2^31 (production
  // measured 4.7 billion `cache_read_tokens` over seven days), and an int cast fails the whole
  // query with `integer out of range` — the usage page answered `500` for exactly that. A double
  // is exact for every integer a router will ever sum (2^53), and postgres.js hands it back as a
  // number, which is why the daily table (`usage-daily-repository.ts`) already chose it.
  const aggregates = {
    requests: countDistinct(usageRecords.correlationId),
    attempts: sql<number>`count(*)::float8`,
    errors: errorAttempts(),
    tokensIn: tokenSum(usageRecords.tokensIn),
    tokensOut: tokenSum(usageRecords.tokensOut),
    cacheReadTokens: tokenSum(usageRecords.cacheReadTokens),
    cacheWriteTokens: tokenSum(usageRecords.cacheWriteTokens),
    costMetered: sql<string>`coalesce(sum(${usageRecords.costEstimate}) filter (where ${usageRecords.costBasis} = 'metered'), 0)::text`,
    costNotional: sql<string>`coalesce(sum(${usageRecords.costEstimate}) filter (where ${usageRecords.costBasis} = 'notional'), 0)::text`,
  }

  // `bucket` is a value in a raw fragment, so no column encoder types it — `::text` names the
  // `date_trunc(text, timestamptz)` overload explicitly rather than leaning on inference from the
  // second argument (the raw-fragment convention `usage-daily-repository.ts` documents).
  const bucketExpr = (bucket: "hour" | "day") =>
    sql<string>`to_char(date_trunc(${bucket}::text, ${usageRecords.createdAt}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

  const latencyAggregates = {
    latencyP50Ms: sql<
      number | null
    >`(percentile_disc(0.5) within group (order by ${usageRecords.latencyMs}))::int`,
    latencyP95Ms: sql<
      number | null
    >`(percentile_disc(0.95) within group (order by ${usageRecords.latencyMs}))::int`,
    routerOverheadP95Ms: sql<
      number | null
    >`(percentile_disc(0.95) within group (order by ${usageRecords.routerOverheadMs}))::int`,
  }

  // What a grouped read selects from and groups on. Owner and tool group on a bucket computed in a
  // subselect (`usage-attribution.ts`); the rest group on their column. Either way the window and
  // filter are applied exactly once.
  const target = (
    window: UsageWindow,
    dimension: UsageDimension,
    filter: UsageFilter,
    attribution: UsageKeyAttribution | undefined,
  ) =>
    isAttributionDimension(dimension)
      ? { ...attributedRaw(inWindow(window, filter), dimension, attribution), where: undefined }
      : {
          from: usageRecords,
          group: sql`${DIMENSION_COLUMNS[dimension]}`,
          where: inWindow(window, filter),
        }

  // Named apart from the returned object so the implementation signatures (attribution optional)
  // are checked against both interface overloads rather than contextually typed from them.
  const breakdown = async (
    window: UsageWindow,
    dimension: UsageDimension,
    ids: readonly (string | null)[] | undefined,
    requestedLimit: number | undefined,
    filter: UsageFilter,
    attribution?: UsageKeyAttribution,
  ) => {
    const limit = requestedLimit ?? 1000
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1001 || (ids?.length ?? 0) > 1000)
      throw new Error("usage breakdown outside bounds")
    const { from, group, where } = target(window, dimension, filter, attribution)
    return db
      .select({
        id: sql<string | null>`${group}::text`,
        ...aggregates,
        ...latencyAggregates,
      })
      .from(from)
      .where(and(where, idsMatch(group, dimension, ids)))
      .groupBy(group)
      .orderBy(sql`count(*) desc`)
      .limit(limit)
  }

  const seriesByDimension = async (
    window: UsageWindow,
    bucket: "hour" | "day",
    dimension: UsageDimension,
    filter: UsageFilter,
    attribution?: UsageKeyAttribution,
  ) => {
    const { from, group, where } = target(window, dimension, filter, attribution)
    return (
      db
        .select({
          id: sql<string | null>`${group}::text`,
          at: bucketExpr(bucket),
          requests: countDistinct(usageRecords.correlationId),
        })
        .from(from)
        .where(where)
        // By ordinal, not by repeating the expression: a second `bucketExpr(bucket)` binds its own
        // parameter placeholder, so Postgres sees `date_trunc($1, …)` and `date_trunc($4, …)` as
        // two different expressions and rejects the select as not grouped.
        .groupBy(sql`1, 2`)
    )
  }

  return {
    tokensSince: createTokensSince(db),

    totals: async (window, filter) => {
      const [row] = await db.select(aggregates).from(usageRecords).where(inWindow(window, filter))
      return row === undefined ? EMPTY_TOTALS : row
    },

    breakdown,
    groupLatency: (window, filter, attribution, ids) =>
      readGroupLatency(db, window, filter, attribution, ids),

    // One scan for the failure split and the rate-limit hour grid: `quota_exhausted` rows also
    // group by their UTC day-of-week and hour, every other outcome groups on nulls there. The same
    // window rows are read either way, so the grid costs two expressions, not a second statement.
    outcomes: async (window, filter) =>
      db
        .select({
          outcome: usageRecords.outcome,
          isoDow: sql<
            number | null
          >`(case when ${usageRecords.outcome} = ${QUOTA_EXHAUSTED}::text then extract(isodow from ${usageRecords.createdAt} at time zone 'UTC') end)::int`,
          hourUtc: sql<
            number | null
          >`(case when ${usageRecords.outcome} = ${QUOTA_EXHAUSTED}::text then extract(hour from ${usageRecords.createdAt} at time zone 'UTC') end)::int`,
          attempts: sql<number>`count(*)::float8`,
        })
        .from(usageRecords)
        .where(inWindow(window, filter))
        // By ordinal: each repeated fragment binds its own parameter, which Postgres would read
        // as a different expression from the selected one (see `seriesByDimension`).
        .groupBy(sql`1, 2, 3`),

    series: async (window, bucket, filter) =>
      db
        .select({
          at: bucketExpr(bucket),
          requests: countDistinct(usageRecords.correlationId),
          attempts: sql<number>`count(*)::float8`,
          errors: errorAttempts(),
        })
        .from(usageRecords)
        .where(inWindow(window, filter))
        .groupBy(sql`1`)
        .orderBy(sql`1`),

    seriesByDimension,

    latency: async (window, filter) => {
      const [row] = await db
        .select({
          // `percentile_disc` returns a value that actually occurred, rather than interpolating
          // between two attempts into a latency nothing experienced.
          p50Ms: sql<
            number | null
          >`(percentile_disc(0.5) within group (order by ${usageRecords.latencyMs}))::int`,
          p95Ms: sql<
            number | null
          >`(percentile_disc(0.95) within group (order by ${usageRecords.latencyMs}))::int`,
          routerOverheadP95Ms: sql<
            number | null
          >`(percentile_disc(0.95) within group (order by ${usageRecords.routerOverheadMs}))::int`,
          // NULL ttfb rows are excluded rather than counted as zero: an attempt that relayed no
          // byte has no time-to-first-byte, and folding it in as 0 would flatter the metric that
          // exists to catch a buffering regression.
          ttfbP95Ms: sql<
            number | null
          >`(percentile_disc(0.95) within group (order by ${usageRecords.ttfbMs}) filter (where ${usageRecords.ttfbMs} is not null))::int`,
        })
        .from(usageRecords)
        .where(inWindow(window, filter))
      return row ?? { p50Ms: null, p95Ms: null, routerOverheadP95Ms: null, ttfbP95Ms: null }
    },
  }
}

/**
 * Narrows a grouped read to the selected group ids — one typed array probe plus an `is null` term
 * for the null group (`usage-filter.ts`, #250); `undefined` when the read is not id-narrowed.
 * The probe's array type is the shared `dimensionIdType` mapping, the same one the history
 * `seriesQuery` reads, so the two call sites cannot disagree (#284).
 */
function idsMatch(
  group: SQL,
  dimension: UsageDimension,
  ids: readonly (string | null)[] | undefined,
): SQL | undefined {
  if (ids === undefined) return undefined
  return groupIdsMatch(group, dimensionIdType(dimension), ids)
}

const EMPTY_TOTALS: UsageRawTotals = {
  requests: 0,
  attempts: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMetered: "0",
  costNotional: "0",
}
