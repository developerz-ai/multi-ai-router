import { type SQL, sql } from "drizzle-orm"
import { andAll, filterConditions } from "./usage-filter"
import {
  historyMeasures,
  rawBeforeDaySql,
  unpricedSinceSql,
  usageRowKinds,
  utcDay,
} from "./usage-history-shared"
import type { UsageFilter, UsageWindow } from "./usage-read-types"

export const historyDimensions = {
  apiKeyId: "api_key_id",
  accountId: "account_id",
  poolId: "pool_id",
  model: "model",
  // Computed by the `labelled` relation in `usage-history-repository.ts`, not a stored column.
  owner: "grp",
  tool: "grp",
} as const
/**
 * What every breakdown ranks on, and so what its row cap cuts by: the whole prompt plus the output.
 * `tokens_in` alone is the uncached rest, which would rank the best-cached traffic last.
 */
export const rankTokens = sql`sum(tokens_in) + sum(cache_read_tokens) + sum(cache_write_tokens) + sum(tokens_out)`
const dayMs = 86400000
const either = (conditions: readonly SQL[]) =>
  conditions.length === 0 ? sql`false` : sql`(${sql.join([...conditions], sql` or `)})`

/**
 * Every usage fact of the window, from the two places one is kept.
 *
 * - A UTC day wholly inside the window is read from the day counters.
 * - A day the window cuts, and every day of an hourly series, is summed from the raw rows, which
 *   alone know the hour. Once retention has deleted that day's rows only its counters are left, so
 *   the day is then read whole, at its midnight: more than was asked for, never a silent zero.
 *   `coverage` carries the horizon (`detailFrom`) that says which one a window got.
 */
export function historySource(window: UsageWindow, hourly: boolean, filter: UsageFilter): SQL {
  // The predicate rides inside every source, so totals, breakdown and both series read the same
  // filtered facts and cannot disagree.
  const matches = andAll(
    filterConditions(filter, {
      apiKeyId: sql`api_key_id`,
      accountId: sql`account_id`,
      poolId: sql`pool_id`,
      model: sql`model`,
    }),
  )
  const from = window.from.getTime()
  const to = window.to.getTime()
  const midnightBefore = (at: number) => Math.floor(at / dayMs) * dayMs
  const midnightAfter = (at: number) => Math.ceil(at / dayMs) * dayMs
  const first = midnightAfter(from)
  const end = midnightBefore(to)
  const days = (start: number, stop: number) =>
    sql`(day >= ${utcDay(start)}::date and day < ${utcDay(stop)}::date)`

  const cuts = (
    hourly || first > end ? [[from, to] as const] : [[from, first] as const, [end, to] as const]
  ).filter(([start, stop]) => start < stop)
  const rawBefore = rawBeforeDaySql()
  const counted = [
    ...(!hourly && first < end ? [days(first, end)] : []),
    ...cuts.map(
      ([start, stop]) =>
        sql`(${days(midnightBefore(start), midnightAfter(stop))} and day < ${rawBefore})`,
    ),
  ]
  const fields = [
    "api_key_id",
    "account_id",
    "pool_id",
    "model",
    ...historyMeasures.slice(0, 9),
  ].join(", ")
  const parts = Object.values(usageRowKinds).flatMap(({ counters, unpriced, rows, at, facts }) => {
    const within = cuts.map(
      ([start, stop]) =>
        sql`(${at} >= ${new Date(start).toISOString()} and ${at} < ${new Date(stop).toISOString()})`,
    )
    return [
      sql`select day::timestamp at time zone 'UTC' as event_at, ${sql.raw(fields)}, ${unpriced} from ${counters}
        where ${either(counted)}${matches}`,
      facts(
        sql`${rows} where ${either(within)} and ${at} >= ${rawBefore}::timestamp at time zone 'UTC'${matches}`,
      ),
    ]
  })
  // The unpriced measure counts only days on or after its first measured one, wherever they are
  // read from.
  return sql`select event_at, ${sql.raw(fields)},
      case when (event_at at time zone 'UTC')::date >= ${unpricedSinceSql()} then unpriced_attempts end as unpriced_attempts
    from (${sql.join(parts, sql` union all `)}) usage`
}
export function historySums(window: UsageWindow) {
  const names = [
    "requests",
    "attempts",
    "errors",
    "tokensIn",
    "tokensOut",
    "cacheReadTokens",
    "cacheWriteTokens",
    "costMetered",
    "costNotional",
  ]
  const since = unpricedSinceSql()
  // The last day any instant of the window can fall on: `to` is exclusive, so a window ending at
  // exact midnight never touches that day.
  const lastDay = new Date(Math.floor((window.to.getTime() - 1) / dayMs) * dayMs)
    .toISOString()
    .slice(0, 10)
  return sql.join(
    [
      ...historyMeasures
        .slice(0, 9)
        .map(
          (column, index) =>
            sql`coalesce(sum(${sql.identifier(column)}),0)${index < 7 ? sql`::float8` : sql`::text`} as ${sql.identifier(names[index] as string)}`,
        ),
      // Null only when the window lies wholly before measurement; a group with nothing measured
      // inside a window that reaches past `since` reads 0, because the window did measure.
      sql`(case when ${since} > ${lastDay}::date then null::float8 else coalesce(sum(${sql.identifier("unpriced_attempts")}),0) end)::float8 as "unpricedAttempts"`,
      sql`${since}::text as "unpricedSince"`,
    ],
    sql`, `,
  )
}
