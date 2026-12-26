import type { UsageHistoryRepository } from "@multi-ai-router/db"
import { type ResolvedWindow, resolveWindow, type UsageWindowQuery } from "./window"

export interface ReadWindow extends ResolvedWindow {
  /**
   * The window cuts through a UTC day whose raw rows retention has deleted. Only that day's counter
   * is left, so the figures count all of it.
   */
  readonly wholeDays: boolean
}

const DAY_MS = 24 * 60 * 60 * 1_000

/**
 * The window a usage read covers, resolved against the database clock inside the caller's
 * snapshot. The summary and the CSV export both call this, so a given query names the same
 * instants in both: "lifetime" starts at the first counted day rather than the epoch.
 */
export async function resolveReadWindow(
  history: Pick<UsageHistoryRepository, "clock">,
  query: UsageWindowQuery,
): Promise<ReadWindow> {
  const { dbNow, earliestAt, detailFrom } = await history.clock()
  const requested = resolveWindow(query, dbNow)
  const { to } = requested
  const from =
    requested.label !== "lifetime"
      ? requested.from
      : earliestAt !== null && earliestAt < to
        ? earliestAt
        : to
  const withoutDetail = (at: Date) => detailFrom !== null && at < detailFrom
  const cutsDay = (at: Date) => at.getTime() % DAY_MS !== 0 && withoutDetail(at)
  return {
    ...requested,
    from,
    // A day without its raw rows has no hours to draw.
    bucket: withoutDetail(from) ? "day" : requested.bucket,
    wholeDays: cutsDay(from) || cutsDay(to),
  }
}
