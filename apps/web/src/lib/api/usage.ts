import type { FailureCount } from "../failure-classes"
import type { UsageWindowLabel } from "./usage-window"

// Usage reads, backed by `GET /api/admin/usage`.
//
// The wire shape differs from what this module hands the console in four ways,
// and each difference is deliberate rather than incidental:
//
//   - **Costs arrive as strings.** They are Postgres `numeric`, and serialising
//     them as JSON numbers would round money through a float. They are parsed
//     once here, at the edge, so no component has to know.
//   - **A label may be null**, with a `note` saying why: `deleted` when the key
//     or account is gone (usage rows outlive what they name; for a key: no live row and no
//     tombstone), `none` when the dimension did not apply (for a pool: no pool was in play,
//     because the key's scope was `all` or an explicit account list, or the attempt failed before
//     an account was selected; for an owner or tool: the request carried no key), and, on the owner and tool
//     breakdowns only, `unassigned` when the key exists but names no owner (or tool). All three
//     still render, because spend that happened is still spend and hiding a row would make the
//     breakdown stop adding up to the total printed above it.
//   - **Percentiles are per group** on the wire and are folded into this
//     module\'s flat `UsageTotals`, which is the shape the tables already render.
//   - **`failures.byOutcome` is narrowed to the failures.** The server already
//     drops `success` from that list, and saying so in the type here means no
//     component has to carry a branch for a case the wire cannot contain.
//
// Every series is dense and aligned to `axis`: a quiet bucket is a zero, not a
// missing point, so two rows in a table are comparable at a glance.
//
// Core is imported **as a type only**, for the reason `api/usage-recent.ts`
// records at length: one runtime import of its Zod-backed vocabulary pulls Zod
// into this route's chunk.

export {
  isCustomRange,
  USAGE_WINDOWS,
  type UsageRange,
  type UsageRangeInput,
  type UsageWindow,
  type UsageWindowLabel,
  usageSummaryWindowLabel,
  usageWindowLabel,
} from "./usage-window"

/** The measures every total and every breakdown row carries, in one shape. */
export interface UsageTotals {
  /** Client-facing requests. */
  readonly requests: number
  /** Upstream attempts. Reported beside `requests`, never merged into it. */
  readonly attempts: number
  readonly errors: number
  readonly tokensIn: number
  readonly tokensOut: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  /** Real money, from a priced model. */
  readonly costMetered: number
  /** Attributed spend on a subscription account. Never added to the above. */
  readonly costNotional: number
  /**
   * The four percentile readings are `number | null`, and null survives all the way to the render
   * as `—`: the server sends null where nothing was measured, and coercing that to `0` would print
   * "0 ms" on the overhead tile — a perfect score nobody earned, for a window with no data.
   */
  readonly latencyP50Ms: number | null
  readonly latencyP95Ms: number | null
  /** The router's own added time. Budgeted at <5 ms p99; a regression is a bug. */
  readonly routerOverheadP95Ms: number | null
  /** Time to first byte. Budgeted at zero added TTFT — the number that catches a stream bug the
   *  overhead figure above cannot, because overhead is measured off the critical path and this is
   *  measured on it. */
  readonly ttfbP95Ms: number | null
  /** Traffic the price table cannot see. Null attempts = window predates measurement, not zero. */
  readonly unpriced: {
    readonly attempts: number | null
    readonly since: string
  }
}

/** What an owner row says about its owner's kind: the enum, or `unknown` when the key names none. */
export type UsageOwnerKind = "person" | "service" | "unknown"

/** One row of a leaderboard: a dimension member and its totals. */
export interface UsageBreakdownRow {
  readonly id: string
  readonly label: string
  /** Provider, policy, scope — whatever qualifies the label in that dimension. */
  readonly note: string
  readonly totals: UsageTotals
  /** Requests per bucket, for the inline sparkline. Same length as the series. */
  readonly series: readonly number[]
  /** Key rows only: the key survives solely as a tombstone. Absent on every other dimension. */
  readonly retired?: boolean
  /**
   * Owner rows only, and only for a real owner (never a bucket): a person and a service can share
   * a slug, so the kind is what tells the two rows apart. `unknown` when the key names no kind.
   */
  readonly ownerKind?: UsageOwnerKind
}

/**
 * One bucket of the headline series, undiscarded: `at` names the bucket so a chart can draw a
 * real x-axis, and `attempts`/`errors` ride beside `requests` so the chart can show a failover
 * chain running (attempts diverging from requests) or a bad window (errors climbing) — not just
 * request volume.
 */
export interface UsageChartPoint {
  readonly at: string
  readonly requests: number
  readonly attempts: number
  readonly errors: number
  /**
   * Real money spent in this bucket, and attributed subscription spend beside it — two figures,
   * never added. Absent only when the body did not carry them (a fixture older than the field);
   * the server always sends both, so absent is "not served", never zero.
   */
  readonly costMetered?: number
  readonly costNotional?: number
}

export type UsageDimension = "key" | "owner" | "tool" | "account" | "pool" | "model"

export const USAGE_DIMENSIONS = ["key", "owner", "tool", "account", "pool", "model"] as const

export function usageDimensionLabel(dimension: UsageDimension): string {
  switch (dimension) {
    case "key":
      return "Key"
    case "owner":
      return "Owner"
    case "tool":
      return "Tool"
    case "account":
      return "Account"
    case "pool":
      return "Pool"
    case "model":
      return "Model"
  }
}

/**
 * `totals.errors` taken apart by outcome — the answer to *which* failure that
 * error rate was.
 *
 * One percentage cannot tell an operator whether to wait for a window, top up a
 * balance, or widen a key's scope, and those are three different jobs with three
 * different HTTP statuses behind them (CLAUDE.md non-negotiable 7).
 */
export interface UsageFailureSplit {
  /**
   * Attempts the server's per-outcome scan covered — the denominator for every
   * share drawn from `byOutcome`, and deliberately not `totals.attempts`, which
   * is stitched from the rollup and would make the parts stop summing to the
   * whole.
   */
  readonly attempts: number
  /** Non-success attempts among them. The sum of `byOutcome`. */
  readonly errors: number
  /**
   * True when the window reaches past the raw rows these counts came from. The
   * counts are then a floor, and the panel says so rather than drawing a share
   * of a number missing its older half.
   */
  readonly partial: boolean
  /** One entry per failure outcome that actually occurred, biggest first. */
  readonly byOutcome: readonly FailureCount[]
  /**
   * When rate limits hit: `quota_exhausted` attempts by UTC weekday × hour, seven rows Monday
   * first, each 24 cells from 00:00 UTC, dense. Summed over the whole window and read from the
   * same retained rows as `byOutcome`, so `partial` makes it a floor too. Absent only when the
   * body did not carry it; the card it feeds renders only when present.
   */
  readonly quotaExhaustedByHour?: readonly (readonly number[])[]
}

export interface UsageSummary {
  readonly window: UsageWindowLabel
  /** `hour` for today (or any custom range under ~2 days), `day` for everything else. */
  readonly bucket: "hour" | "day"
  readonly from: string
  readonly to: string
  readonly totals: UsageTotals
  readonly coverage: UsageCoverage
  readonly failures: UsageFailureSplit
  /** One entry per bucket across the window, dense — a quiet bucket is a zero, not a gap. */
  readonly series: readonly UsageChartPoint[]
  readonly byKey: readonly UsageBreakdownRow[]
  /** Folded on (kind, owner) on the server, so a person and a service sharing a slug are two rows. */
  readonly byOwner: readonly UsageBreakdownRow[]
  readonly byTool: readonly UsageBreakdownRow[]
  readonly byAccount: readonly UsageBreakdownRow[]
  readonly byPool: readonly UsageBreakdownRow[]
  readonly byModel: readonly UsageBreakdownRow[]
}

export function breakdownFor(
  summary: UsageSummary,
  dimension: UsageDimension,
): readonly UsageBreakdownRow[] {
  switch (dimension) {
    case "key":
      return summary.byKey
    case "owner":
      return summary.byOwner
    case "tool":
      return summary.byTool
    case "account":
      return summary.byAccount
    case "pool":
      return summary.byPool
    case "model":
      return summary.byModel
  }
}

/** Sums a set of rows. Pure, and the one place totals are derived from parts. */
export function sumTotals(rows: readonly UsageBreakdownRow[]): UsageTotals {
  return rows.reduce<UsageTotals>((acc, row) => addTotals(acc, row.totals), EMPTY_TOTALS)
}

export const EMPTY_TOTALS: UsageTotals = {
  requests: 0,
  attempts: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMetered: 0,
  costNotional: 0,
  // Null, not zero: an empty set has no percentile, and a zero here would sum into "0 ms" tiles
  // that read as a measurement.
  latencyP50Ms: null,
  latencyP95Ms: null,
  routerOverheadP95Ms: null,
  ttfbP95Ms: null,
  unpriced: { attempts: null, since: "infinity" },
}

/**
 * Percentiles are not additive, so the maximum is taken rather than a sum —
 * an aggregate p95 cannot be computed from per-row p95s, and the largest
 * component is the only honest summary available without the raw distribution.
 */
function addTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    requests: a.requests + b.requests,
    attempts: a.attempts + b.attempts,
    errors: a.errors + b.errors,
    tokensIn: a.tokensIn + b.tokensIn,
    tokensOut: a.tokensOut + b.tokensOut,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costMetered: a.costMetered + b.costMetered,
    costNotional: a.costNotional + b.costNotional,
    latencyP50Ms: maxReading(a.latencyP50Ms, b.latencyP50Ms),
    latencyP95Ms: maxReading(a.latencyP95Ms, b.latencyP95Ms),
    routerOverheadP95Ms: maxReading(a.routerOverheadP95Ms, b.routerOverheadP95Ms),
    ttfbP95Ms: maxReading(a.ttfbP95Ms, b.ttfbP95Ms),
    // Rows in one summary share a window and a `since`; null survives only while every row is
    // unmeasured, the same rule the server applies across the window's slices.
    unpriced: {
      attempts:
        a.unpriced.attempts === null && b.unpriced.attempts === null
          ? null
          : (a.unpriced.attempts ?? 0) + (b.unpriced.attempts ?? 0),
      since: b.unpriced.since,
    },
  }
}

/** Max of two readings where null is "unmeasured", not zero — one reading wins over none. */
function maxReading(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

export { fetchUsageSummary } from "./usage-wire"

export interface UsageCoverage {
  readonly timeBasis: "event-time"
  readonly requestsBasis: "terminal" | "mixed-legacy"
  readonly historicalPrecision: "day"
  readonly legacy: boolean
  readonly incomplete: boolean
  readonly bucketWidth: number
  readonly maxChartPoints: number
  readonly retainedDetail: {
    readonly from: string | null
    readonly to: string | null
    readonly attempts: number
    readonly totalAttempts: number
    readonly partial: boolean
  }
  readonly breakdown: {
    readonly maxRows: number
    readonly truncated: readonly string[]
  }
}
