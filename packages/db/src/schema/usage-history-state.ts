import { date, pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * One row (`v2`). Admission and raw retention lock it, so an event is never counted against rows
 * that are being deleted.
 */
export const usageHistoryState = pgTable("usage_history_state", {
  id: text("id").primaryKey(),
  /**
   * Raw rows of UTC days before this one are deleted, or are being deleted. Such a day is read from
   * its counters alone, and an event of one is refused: with its row gone, nothing could tell a
   * second delivery from the first. NULL until retention first runs.
   */
  rawBeforeDay: date("raw_before_day", { mode: "string" }),
  /**
   * First fully measured day of the unpriced-attempts measure, seeded by its migration to the day
   * after it runs. Days before it were written without the measure, so reads report them as not
   * measured rather than as zero.
   */
  unpricedSince: date("unpriced_since", { mode: "string" }),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
})
