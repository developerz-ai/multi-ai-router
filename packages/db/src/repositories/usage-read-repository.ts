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
  // number.
  const aggregates = {
    requests: countDistinct(usageRecords.correlationId),
    attempts: sql<number>`count(*)::float8`,
    // A value in a raw fragment has no column encoder, so `::text` states the parameter's type.
    errors: sql<number>`count(*) filter (where ${usageRecords.outcome} <> ${USAGE_OUTCOME_SUCCESS}::text)::float8`,
    tokensIn: tokenSum(usageRecords.tokensIn),
    tokensOut: tokenSum(usageRecords.tokensOut),
    cacheReadTokens: tokenSum(usageRecords.cacheReadTokens),
    cacheWriteTokens: tokenSum(usageRecords.cacheWriteTokens),
    costMetered: sql<string>`coalesce(sum(${usageRecords.costEstimate}) filter (where ${usageRecords.costBasis} = 'metered'), 0)::text`,
    costNotional: sql<string>`coalesce(sum(${usageRecords.costEstimate}) filter (where ${usageRecords.costBasis} = 'notional'), 0)::text`,
  }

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

  return {
    tokensSince: createTokensSince(db),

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
        // as a different expression from the selected one.
        .groupBy(sql`1, 2, 3`),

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
