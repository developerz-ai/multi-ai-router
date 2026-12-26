import type { UsageExportRow } from "./usage-export-repository"
import type { UsageGroupIds } from "./usage-group-latency"
import type { UsageGroupSeries } from "./usage-history-group-series"
import type { UsageRetentionInput } from "./usage-history-maintenance"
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

export interface UsageHistoryClock {
  readonly dbNow: Date
  /** Midnight of the first UTC day with a counter; null before the first request. */
  readonly earliestAt: Date | null
  /**
   * The first instant from which every raw row is still stored; null while none was ever deleted.
   * A day before it is known only as a whole: no hourly series, and a window that cuts it counts
   * all of it.
   */
  readonly detailFrom: Date | null
}
export interface UsageHistoryCoverage extends UsageHistoryClock {
  /** The window holds days counted before 2.16, whose request counts are approximate. */
  readonly legacy: boolean
  /** The first and last raw attempt inside the window. */
  readonly rawFrom: Date | null
  readonly rawTo: Date | null
}
export interface UsageHistoryRepository {
  /** What resolving a window needs, before there is a window to ask {@link coverage} about. */
  clock(): Promise<UsageHistoryClock>
  coverage(window: UsageWindow): Promise<UsageHistoryCoverage>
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
  /** Purges one bounded batch of day counters older than the window and returns how many went. */
  deleteRetainedHistory(input: UsageRetentionInput): Promise<number>
}
