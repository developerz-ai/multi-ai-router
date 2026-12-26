import { eq, getTableColumns, type SQLWrapper, sql } from "drizzle-orm"
import type { PgTable } from "drizzle-orm/pg-core"
import type { Database, DatabaseExecutor } from "../client"
import { usageHistoryState } from "../schema/usage-history-state"
import { usageRecords } from "../schema/usage-records"
import {
  type UsageRequestTerminalInsert,
  usageRequestTerminals,
} from "../schema/usage-request-terminals"
import { usageRowKinds, utcDay } from "./usage-history-shared"
import { PG_MAX_BIND_PARAMETERS, type UsageRecordInsert } from "./usage-repository"

export interface UsageBatchInsert {
  readonly attempts: readonly UsageRecordInsert[]
  readonly terminals: readonly UsageRequestTerminalInsert[]
}
export interface UsageBatchResult {
  readonly insertedAttempts: number
  readonly insertedTerminals: number
}

/** The event's day is past raw retention, so whether it was counted already cannot be known. */
export class UsageHistoryExpired extends Error {
  constructor() {
    super("usage event precedes the retained history horizon")
    this.name = "UsageHistoryExpired"
  }
}

/** Counts every column of the table, bound or defaulted, so a new one cannot overflow a Bind. */
function* chunks<T>(rows: readonly T[], table: PgTable): Generator<T[]> {
  const size = Math.floor((PG_MAX_BIND_PARAMETERS - 1) / Object.keys(getTableColumns(table)).length)
  for (let start = 0; start < rows.length; start += size) yield rows.slice(start, start + size)
}

/**
 * Stores rows and adds them to their day's counters in one statement. A row whose id is stored
 * already is skipped by the primary key and never reaches the counters: that is what makes a
 * redelivered batch count once.
 */
async function admit(
  tx: DatabaseExecutor,
  kind: keyof typeof usageRowKinds,
  insert: SQLWrapper,
): Promise<number> {
  const { counters, facts, measures } = usageRowKinds[kind]
  const list = (render: (measure: string) => string) => sql.raw(measures.map(render).join(", "))
  const [row] = await tx.execute<{ inserted: number }>(sql`
    with inserted as ${insert},
    counted as (
      insert into ${counters} as d (day, api_key_id, account_id, pool_id, model, basis, ${list((m) => m)})
      select (event_at at time zone 'UTC')::date, api_key_id, account_id, pool_id, model, 'live', ${list((m) => `sum(${m})`)}
      from (${facts(sql`inserted`)}) facts group by 1, 2, 3, 4, 5
      on conflict (day, api_key_id, account_id, pool_id, model, basis) do update
        set ${list((m) => `${m} = coalesce(d.${m}, 0) + excluded.${m}`)}, updated_at = clock_timestamp()
    )
    select count(*)::int as inserted from inserted`)
  return row?.inserted ?? 0
}

export function createUsageBatchMutation(db: Database) {
  return async ({ attempts, terminals }: UsageBatchInsert): Promise<UsageBatchResult> => {
    if (attempts.length + terminals.length === 0)
      return { insertedAttempts: 0, insertedTerminals: 0 }
    return db.transaction(async (tx) => {
      // Held to the commit: raw retention moves the horizon under the same lock, and two flushes
      // cannot take the counter rows in different orders.
      const [state] = await tx
        .select({ rawBeforeDay: usageHistoryState.rawBeforeDay })
        .from(usageHistoryState)
        .where(eq(usageHistoryState.id, "v2"))
        .for("update")
      if (state === undefined) throw new Error("usage history state missing")
      const horizon = state.rawBeforeDay
      const expired = (at: Date | undefined) =>
        horizon !== null && at !== undefined && utcDay(at) < horizon
      if (
        attempts.some((row) => expired(row.createdAt)) ||
        terminals.some((row) => expired(row.settledAt))
      )
        throw new UsageHistoryExpired()

      let insertedAttempts = 0
      for (const batch of chunks(attempts, usageRecords))
        insertedAttempts += await admit(
          tx,
          "attempt",
          tx
            .insert(usageRecords)
            .values(batch)
            .onConflictDoNothing({ target: usageRecords.id })
            .returning(),
        )
      let insertedTerminals = 0
      for (const batch of chunks(terminals, usageRequestTerminals))
        insertedTerminals += await admit(
          tx,
          "terminal",
          tx
            .insert(usageRequestTerminals)
            .values(batch)
            .onConflictDoNothing({ target: usageRequestTerminals.correlationId })
            .returning(),
        )
      return { insertedAttempts, insertedTerminals }
    })
  }
}
