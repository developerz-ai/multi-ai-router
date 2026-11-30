import type { UsageOutcomeCount, UsageOutcomeHourCount } from "@multi-ai-router/db"

/**
 * Rate-limited attempts by UTC weekday and hour: seven rows, Monday first (ISO day 1 at index 0),
 * each twenty-four hour cells, 00:00 UTC at index 0. Dense — an hour with none is a zero. Summed
 * over the whole window, so a 30-day window adds four or five of each weekday into one cell.
 */
export type QuotaHourGrid = readonly (readonly number[])[]

export interface OutcomeScan {
  /** One row per outcome, the hour split folded away. Unordered, like the repository's scan. */
  readonly outcomes: readonly UsageOutcomeCount[]
  readonly quotaExhaustedByHour: QuotaHourGrid
}

export function emptyQuotaHourGrid(): number[][] {
  return Array.from({ length: 7 }, () => new Array<number>(24).fill(0))
}

/**
 * Folds the repository's one outcome scan (`UsageReadRepository.outcomes`) into the per-outcome
 * counts the failure split reads and the 7 × 24 grid behind "when do rate limits hit".
 *
 * Pure. A row with an hour outside the grid is a broken scan, not data to drop: it throws.
 */
export function foldOutcomeScan(rows: readonly UsageOutcomeHourCount[]): OutcomeScan {
  const byOutcome = new Map<UsageOutcomeCount["outcome"], number>()
  const grid = emptyQuotaHourGrid()
  for (const row of rows) {
    byOutcome.set(row.outcome, (byOutcome.get(row.outcome) ?? 0) + row.attempts)
    if (row.outcome !== "quota_exhausted") continue
    const cells = row.isoDow === null ? undefined : grid[row.isoDow - 1]
    if (cells === undefined || row.hourUtc === null || cells[row.hourUtc] === undefined)
      throw new Error(`rate-limit scan row outside the week grid: ${row.isoDow}/${row.hourUtc}`)
    cells[row.hourUtc] = (cells[row.hourUtc] ?? 0) + row.attempts
  }
  return {
    outcomes: [...byOutcome].map(([outcome, attempts]) => ({ outcome, attempts })),
    quotaExhaustedByHour: grid,
  }
}
