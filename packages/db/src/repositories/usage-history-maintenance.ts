import { eq, sql } from "drizzle-orm"
import type { Database } from "../client"
import { usageHistoryState } from "../schema/usage-history-state"
import { deleteOldestBatch } from "./bounded-delete"
import { rawBeforeDaySql, usageRowKinds } from "./usage-history-shared"

export interface UsageRetentionInput {
  readonly retentionDays: number
  readonly limit: number
}

/** The first UTC day a retention window keeps, by the database's clock. */
function firstKeptDay(retentionDays: number) {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1)
    throw new Error("usage retention days outside bounds")
  return sql`((clock_timestamp() at time zone 'UTC')::date - ${retentionDays}::int)`
}

const kinds = [usageRowKinds.attempt, usageRowKinds.terminal]

/**
 * Deletes one bounded batch of day counters older than the window, oldest day first.
 *
 * Never a day whose raw rows can still be read, whatever window it is given: its hours would then
 * show traffic its total denies. The horizon only moves forward, so reading it unlocked is safe.
 */
export function createUsageHistoryRetention(db: Database) {
  return async ({ retentionDays, limit }: UsageRetentionInput): Promise<number> => {
    const [kept] = await db.execute<{ day: string }>(
      sql`select least(${firstKeptDay(retentionDays)}, ${rawBeforeDaySql()})::text as day`,
    )
    if (kept === undefined) throw new Error("usage clock unavailable")
    let deleted = 0
    for (const { counters: table } of kinds)
      if (deleted < limit)
        deleted += await deleteOldestBatch({
          db,
          table,
          id: table.id,
          agedBy: table.day,
          cutoff: kept.day,
          limit: limit - deleted,
        })
    return deleted
  }
}

/**
 * Deletes one bounded batch of raw rows whose whole UTC day is older than the window.
 *
 * The horizon moves first, in the same transaction, and never back: from then on those days are
 * read from their counters alone and an event of theirs is refused, however many batches the
 * deletion takes.
 */
export function createUsageDetailRetention(db: Database) {
  return ({ retentionDays, limit }: UsageRetentionInput): Promise<number> =>
    db.transaction(async (tx) => {
      const [state] = await tx
        .update(usageHistoryState)
        .set({
          rawBeforeDay: sql`greatest(${usageHistoryState.rawBeforeDay}, ${firstKeptDay(retentionDays)})`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(usageHistoryState.id, "v2"))
        .returning({ day: usageHistoryState.rawBeforeDay })
      if (typeof state?.day !== "string") throw new Error("usage history state missing")
      const cutoff = new Date(state.day)
      let deleted = 0
      for (const { rows: table, id, at: agedBy } of kinds)
        if (deleted < limit)
          deleted += await deleteOldestBatch({
            db: tx,
            table,
            id,
            agedBy,
            cutoff,
            limit: limit - deleted,
          })
      return deleted
    })
}
