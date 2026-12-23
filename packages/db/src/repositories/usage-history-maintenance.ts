import { asc, eq, sql } from "drizzle-orm"
import type { Database, DatabaseExecutor } from "../client"
import { usageAttemptDailyV2, usageRequestDailyV2 } from "../schema/usage-aggregate-v2"
import { usageContributions } from "../schema/usage-contributions"
import { usageDaily } from "../schema/usage-daily"
import { usageHistoryState } from "../schema/usage-history-state"
import { usageRecords } from "../schema/usage-records"
import { usageRequestTerminals } from "../schema/usage-request-terminals"
import { applyUsageContributions, type ContributionRow } from "./usage-contribution-aggregate"
import { attemptContribution, usagePayloadHash } from "./usage-contribution-values"
import { boundUsageBatch, lockUsageHistory } from "./usage-history-lock"

/**
 * Moves the banked-through watermark to the newest retained `(created_at, id)`, never backward.
 * Only valid inside a sweep that has just proven the whole table banked, holding the history lock
 * that serializes every admission (each of which writes its contribution in its own transaction).
 */
async function advanceBankedWatermark(tx: DatabaseExecutor) {
  await tx.execute(sql`
    with newest as (select created_at, id from ${usageRecords} order by created_at desc, id desc limit 1)
    update ${usageHistoryState} s
    set banked_through_at = newest.created_at, banked_through_id = newest.id
    from newest
    where s.id = 'v2'
      and (s.banked_through_at is null or s.banked_through_id is null
        or (newest.created_at, newest.id) > (s.banked_through_at, s.banked_through_id))`)
}

/** ` and (created_at, id) > cursor`, or nothing: where an ordered sweep resumes. */
function afterSql(after: { createdAt: Date; id: string } | undefined) {
  if (after === undefined) return sql``
  const at = sql`${after.createdAt.toISOString()}::timestamptz`
  return sql`and ${usageRecords.createdAt} >= ${at} and (${usageRecords.createdAt},${usageRecords.id}) > (${at},${after.id}::uuid)`
}

export function createUsageHistoryMaintenance(db: Database) {
  // A committed sweep advances through the indexed event clock. Exhaustion resets this hint so
  // newly arrived older legacy rows are picked up next sweep; correctness remains receipt-based.
  // One per mode: a sweep resumed from where a full scan stopped would anti-join everything after
  // it under the history lock, and a full scan resumed from a sweep's place would skip rows.
  const cursors: Record<"sweep" | "full", { createdAt: Date; id: string } | undefined> = {
    sweep: undefined,
    full: undefined,
  }
  /** A raw row with no banked receipt: what a sweep adopts. */
  const unbanked = sql`not exists (select 1 from ${usageContributions} c where c.kind = 'attempt' and c.id = ${usageRecords.id} and c.source <> 'legacy_pending')`
  const backfill = async ({ limit, fullScan = false }: { limit: number; fullScan?: boolean }) => {
    boundUsageBatch(limit)
    const mode = fullScan ? "full" : "sweep"
    const cursor = cursors[mode]
    // A full scan anti-joins every retained row (prod: 1.1M rows, 10-14 s, zero ever found), and
    // under the history lock that stalled every usage admission for as long. So the search runs
    // first, without the lock, and is bounded: it picks at most `limit` candidates. Admission
    // commits a row and its receipt in one transaction, so a snapshot sees both or neither, and a
    // row unbanked here is a real candidate. The lock is then taken only to revalidate and adopt
    // those ids. Nothing is proven about the rest of the table, so this path moves no watermark.
    let candidates: { id: string; createdAt: Date }[] | undefined
    if (fullScan) {
      candidates = await db
        .select({ id: usageRecords.id, createdAt: usageRecords.createdAt })
        .from(usageRecords)
        .where(sql`${unbanked} ${afterSql(cursor)}`)
        .orderBy(asc(usageRecords.createdAt), asc(usageRecords.id))
        .limit(limit)
      if (candidates.length === 0) {
        cursors.full = undefined
        return { processed: 0, remaining: false }
      }
    }
    const chosen = candidates
    const committed = await db.transaction(async (tx) => {
      const { state, dbNow } = await lockUsageHistory(tx)
      // A fresh sweep starts at the banked-through watermark, not the table start: every row at or
      // below it was proven banked, and re-proving it hourly was a full anti-join under this lock
      // (prod: 28 % of all DB time, 0 rows found — 10.5 / 12.9). Only a lock-free pre-2.16 writer
      // can land a row below the watermark later; `fullScan` is the rare pass that adopts those.
      const watermark =
        !fullScan && state.bankedThroughAt !== null && state.bankedThroughId !== null
          ? { createdAt: state.bankedThroughAt, id: state.bankedThroughId }
          : undefined
      const fresh = cursor === undefined
      const after = cursor ?? watermark
      const rows = await tx
        .select()
        .from(usageRecords)
        .where(
          chosen === undefined
            ? sql`${unbanked} ${afterSql(after)}`
            : sql`${unbanked} and ${usageRecords.id} = any(${sql.param(chosen.map((row) => row.id))}::uuid[])`,
        )
        .orderBy(asc(usageRecords.createdAt), asc(usageRecords.id))
        .limit(limit)
      const days = [...new Set(rows.map((row) => row.createdAt.toISOString().slice(0, 10)))]
      const banked = days.length
        ? await tx
            .selectDistinct({ day: usageDaily.day })
            .from(usageDaily)
            .where(
              sql`${usageDaily.day} in (select jsonb_array_elements_text(${JSON.stringify(days)}::jsonb)::date)`,
            )
        : []
      const baselineDays = new Set(banked.map((row) => row.day))
      const inputs = rows.map((row) => {
        const day = row.createdAt.toISOString().slice(0, 10)
        // NULL IDs may be an old FK deletion after banking; they never prove omitted evidence.
        const expired = state.retentionBeforeDay !== null && day < state.retentionBeforeDay
        const source =
          expired || (row.ingestedAt === null && baselineDays.has(day))
            ? ("legacy_baseline" as const)
            : row.ingestedAt === null
              ? ("legacy_unbanked" as const)
              : ("legacy_overlap" as const)
        const input = {
          id: row.id,
          kind: "attempt" as const,
          day,
          source,
          payloadHash: usagePayloadHash(row),
          payload: attemptContribution(row, dbNow),
        }
        return input
      })
      const admitted =
        inputs.length === 0
          ? []
          : ([
              ...(await tx.execute(sql`
        insert into ${usageContributions} (id,kind,day,source,payload_hash,payload)
        select (p->>'id')::uuid, p->>'kind', (p->>'day')::date, p->>'source', p->>'payloadHash', p->'payload'
        from jsonb_array_elements(${JSON.stringify(inputs)}::jsonb) p
        on conflict (kind,id) do update set source = excluded.source where usage_contributions.source = 'legacy_pending'
        returning id,kind,day,source,payload_hash as "payloadHash",payload,ingested_at as "ingestedAt"`)),
            ] as unknown as ContributionRow[])
      await applyUsageContributions(tx, admitted)
      // A sweep that began at the start of the table — or at the watermark, which already proves
      // everything before it — and ended short of its limit has just banked every unbanked row
      // there is, inside this transaction. That is the only moment the watermark is provable
      // (#275); a resumed sweep says nothing about rows before its cursor. A `legacy_overlap`
      // adoption is evidence a lock-free pre-2.16 writer was active, whose rows can land below any
      // watermark; do not certify a sweep that saw one.
      const sawLockFreeWriter = inputs.some((input) => input.source === "legacy_overlap")
      if (chosen === undefined && fresh && rows.length < limit && !sawLockFreeWriter)
        await advanceBankedWatermark(tx)
      // A full sweep resumes past what it chose, adopted or not: a candidate banked meanwhile is
      // done, and "more" is whether the bounded search filled its limit.
      return chosen === undefined
        ? { processed: rows.length, remaining: rows.length === limit, last: rows.at(-1) }
        : { processed: rows.length, remaining: chosen.length === limit, last: chosen.at(-1) }
    })
    cursors[mode] =
      committed.remaining && committed.last !== undefined
        ? { createdAt: committed.last.createdAt, id: committed.last.id }
        : undefined
    return { processed: committed.processed, remaining: committed.remaining }
  }
  const rollupDay = async (at: Date) =>
    db.transaction(async (tx) => {
      const { state, dbNow } = await lockUsageHistory(tx)
      const day = at.toISOString().slice(0, 10)
      if (
        day >= dbNow.toISOString().slice(0, 10) ||
        (state.retentionBeforeDay !== null && day < state.retentionBeforeDay)
      )
        return 0
      const [count] = await tx.execute(
        sql`select count(*)::int as count from ${usageContributions} where day = ${day}::date and source in ('live','legacy_unbanked','legacy_overlap')`,
      )
      await tx.delete(usageAttemptDailyV2).where(eq(usageAttemptDailyV2.day, day))
      await tx.delete(usageRequestDailyV2).where(eq(usageRequestDailyV2.day, day))
      await applyUsageContributions(tx, [], day)
      return Number(count?.count ?? 0)
    })
  const deleteOlderThan = async (cutoff: Date, limit: number) => {
    boundUsageBatch(limit)
    return db.transaction(async (tx) => {
      const { state, dbNow } = await lockUsageHistory(tx)
      const requested = cutoff < dbNow ? cutoff : dbNow
      const day = requested.toISOString().slice(0, 10)
      const horizon =
        state.retentionBeforeDay !== null && state.retentionBeforeDay > day
          ? state.retentionBeforeDay
          : day
      await tx
        .update(usageHistoryState)
        .set({ retentionBeforeDay: horizon, updatedAt: dbNow })
        .where(eq(usageHistoryState.id, "v2"))
      let deleted = 0
      for (const table of [usageDaily, usageAttemptDailyV2, usageRequestDailyV2]) {
        const ids = await tx
          .select({ id: table.id })
          .from(table)
          .where(sql`${table.day} < ${horizon}::date`)
          // `day` alone: which rows of the oldest day go first is irrelevant, and a second key
          // would sort every expired row per batch instead of riding the day-leading index.
          .orderBy(table.day)
          .limit(limit - deleted)
        if (ids.length)
          deleted += (
            await tx
              .delete(table)
              .where(
                sql`${table.id} in (select jsonb_array_elements_text(${JSON.stringify(ids.map((row) => row.id))}::jsonb)::uuid)`,
              )
              .returning({ id: table.id })
          ).length
        if (deleted >= limit) return deleted
      }
      deleted += [
        ...(await tx.execute(sql`
        delete from ${usageContributions} where (kind,id) in (
          select kind,id from ${usageContributions} where day < ${horizon}::date
          order by day limit ${limit - deleted}) returning id`)),
      ].length
      return deleted
    })
  }
  const deleteRetainedHistory = async ({
    retentionDays,
    limit,
  }: {
    retentionDays: number
    limit: number
  }) => {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1)
      throw new Error("usage retention days outside bounds")
    const [clock] = await db.execute(sql`select clock_timestamp() as now`)
    return deleteOlderThan(
      new Date(new Date(clock?.now as string).getTime() - retentionDays * 86400000),
      limit,
    )
  }
  return { backfill, rollupDay, deleteOlderThan, deleteRetainedHistory }
}

export function createUsageDetailRetention(db: Database) {
  const deleteOlderThan = async (cutoff: Date, limit: number) => {
    boundUsageBatch(limit)
    return db.transaction(async (tx) => {
      const { dbNow, state } = await lockUsageHistory(tx)
      const before = cutoff < dbNow ? cutoff : dbNow
      const ids = await tx
        .select({ id: usageRecords.id })
        .from(usageRecords)
        .where(
          sql`${usageRecords.createdAt} < ${before.toISOString()} and (exists (select 1 from ${usageContributions} c where c.kind = 'attempt' and c.id = ${usageRecords.id} and c.source <> 'legacy_pending') or (${state.retentionBeforeDay}::date is not null and ${usageRecords.createdAt} < ${state.retentionBeforeDay}::date))`,
        )
        .orderBy(usageRecords.createdAt, usageRecords.id)
        .limit(limit)
      let deleted = ids.length
        ? (
            await tx
              .delete(usageRecords)
              .where(
                sql`${usageRecords.id} in (select jsonb_array_elements_text(${JSON.stringify(ids.map((row) => row.id))}::jsonb)::uuid)`,
              )
              .returning({ id: usageRecords.id })
          ).length
        : 0
      if (deleted < limit) {
        const terminalIds = await tx
          .select({ id: usageRequestTerminals.correlationId })
          .from(usageRequestTerminals)
          .where(sql`${usageRequestTerminals.settledAt} < ${before.toISOString()}`)
          .orderBy(usageRequestTerminals.settledAt, usageRequestTerminals.correlationId)
          .limit(limit - deleted)
        if (terminalIds.length)
          deleted += (
            await tx
              .delete(usageRequestTerminals)
              .where(
                sql`${usageRequestTerminals.correlationId} in (select jsonb_array_elements_text(${JSON.stringify(terminalIds.map((row) => row.id))}::jsonb)::uuid)`,
              )
              .returning({ id: usageRequestTerminals.correlationId })
          ).length
      }
      return deleted
    })
  }
  const deleteRetainedBatch = async ({
    retentionDays,
    limit,
  }: {
    retentionDays: number
    limit: number
  }) => {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1)
      throw new Error("usage retention days outside bounds")
    const [clock] = await db.execute(sql`select clock_timestamp() as now`)
    return deleteOlderThan(
      new Date(new Date(clock?.now as string).getTime() - retentionDays * 86400000),
      limit,
    )
  }
  return { deleteOlderThan, deleteRetainedBatch }
}
