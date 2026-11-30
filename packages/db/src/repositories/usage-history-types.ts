import type { UsageExportRow } from "./usage-export-repository"
import type { UsageGroupIds } from "./usage-group-latency"
import type { UsageGroupSeries } from "./usage-history-group-series"
import type { UsageSummaryAggregates } from "./usage-history-summary"
import type {
  UsageAttributedDimension,
  UsageColumnDimension,
  UsageFilter,
  UsageGroupRow,
  UsageGroupSeriesPoint,
  UsageHistorySeriesPoint,
  UsageKeyAttribution,
  UsageReadRepository,
  UsageTotals,
  UsageWindow,
} from "./usage-read-repository"
import type { UsageWeekRead } from "./usage-week-read"

export interface UsageHistoryCoverage {
  readonly dbNow: Date
  readonly earliestAt: Date | null
  readonly legacy: boolean
  readonly incomplete: boolean
  readonly rawFrom: Date | null
  readonly rawTo: Date | null
  readonly timeBasis: "event-time"
  readonly requestsBasis: "terminal" | "mixed-legacy"
  readonly historicalPrecision: "day"
}
export interface UsageHistoryRepository {
  /**
   * Just the database clock and the earliest retained instant, for the window-resolution step that
   * needs nothing else. A whole `coverage()` call there would run its `pending`/`legacy` checks over
   * every retained row for a result the window never reads — see docs/idea/08-observability.md.
   */
  clock(): Promise<Pick<UsageHistoryCoverage, "dbNow" | "earliestAt">>
  coverage(window?: UsageWindow): Promise<UsageHistoryCoverage>
  totals(window: UsageWindow, filter: UsageFilter): Promise<UsageTotals>
  breakdown(
    window: UsageWindow,
    dimension: UsageColumnDimension,
    limit: number | undefined,
    filter: UsageFilter,
  ): Promise<UsageGroupRow[]>
  breakdown(
    window: UsageWindow,
    dimension: UsageAttributedDimension,
    limit: number | undefined,
    filter: UsageFilter,
    attribution: UsageKeyAttribution,
  ): Promise<UsageGroupRow[]>
  /**
   * `totals` and all six `breakdown`s (each cut at `limit`, owner/tool via `attribution`) in one
   * statement over one `facts` scan — identical results, one round trip instead of seven.
   * `attribution.ids` must be unique.
   */
  summaryAggregates(
    window: UsageWindow,
    limit: number,
    filter: UsageFilter,
    attribution: UsageKeyAttribution,
  ): Promise<UsageSummaryAggregates>
  series(
    window: UsageWindow,
    bucket: "hour" | "day",
    bucketWidth: number | undefined,
    filter: UsageFilter,
  ): Promise<UsageHistorySeriesPoint[]>
  seriesByDimension(
    window: UsageWindow,
    bucket: "hour" | "day",
    dimension: UsageColumnDimension,
    bucketWidth: number | undefined,
    ids: readonly (string | null)[] | undefined,
    filter: UsageFilter,
  ): Promise<UsageGroupSeriesPoint[]>
  seriesByDimension(
    window: UsageWindow,
    bucket: "hour" | "day",
    dimension: UsageAttributedDimension,
    bucketWidth: number | undefined,
    ids: readonly (string | null)[] | undefined,
    filter: UsageFilter,
    attribution: UsageKeyAttribution,
  ): Promise<UsageGroupSeriesPoint[]>
  /**
   * {@link UsageHistoryRepository.seriesByDimension} for all six dimensions in one statement
   * (`usage-history-group-series.ts`), narrowed to the ids each breakdown selected. Optional only
   * so a hand-built repository stays valid; the real one always has it.
   */
  seriesByDimensions?(
    window: UsageWindow,
    bucket: "hour" | "day",
    bucketWidth: number | undefined,
    ids: UsageGroupIds,
    filter: UsageFilter,
    attribution: UsageKeyAttribution,
  ): Promise<UsageGroupSeries>
  /**
   * At most `limit` rows at UTC day x key x account x pool x model for the CSV export, over the
   * same source and (required) filter as `totals`. The caller asks for `cap + 1` to learn it is
   * over the cap.
   */
  exportRows(window: UsageWindow, filter: UsageFilter, limit: number): Promise<UsageExportRow[]>
  /**
   * One whole UTC week at key x account x pool x model for the weekly report, over the same source
   * as `totals`. The window must be whole UTC days. Throws `UsageWeekRowCeilingError` when the week has
   * more than `ceiling` rows, never a truncated read.
   */
  weekRows(window: UsageWindow, ceiling: number): Promise<UsageWeekRead>
  /** All history and retained detail reads use one repeatable-read snapshot. */
  withSnapshot<T>(
    callback: (history: UsageHistoryRepository, raw: UsageReadRepository) => Promise<T>,
  ): Promise<T>
  /**
   * Bounded exact source-era registration; never guesses legacy terminal ownership. A fresh sweep
   * starts at the banked-through watermark; `fullScan` starts at the table's first row instead, to
   * adopt rows a lock-free pre-2.16 writer landed below it. Run that on a long cadence only.
   */
  backfill(input: {
    readonly limit: number
    readonly fullScan?: boolean
  }): Promise<{ readonly processed: number; readonly remaining: boolean }>
  /** DB-clock closed-day reconciliation of V2 receipts only; legacy baselines are immutable. */
  rollupDay(day: Date): Promise<number>
  /** Advances the durable history horizon and purges one bounded aggregate/receipt batch. */
  deleteRetainedHistory(input: {
    readonly retentionDays: number
    readonly limit: number
  }): Promise<number>
  deleteOlderThan(cutoff: Date, limit: number): Promise<number>
}
