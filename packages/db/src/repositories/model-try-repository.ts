import { and, asc, count, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm"
import type { Database } from "../client"
import { type ModelTryRow, modelTries } from "../schema/model-tries"
import { usageRecords } from "../schema/usage-records"

export interface ModelTryKey {
  readonly accountId: string
  readonly modelId: string
}

/** What an Account's own traffic last said about one model. Null: nothing of that kind, never both. */
export interface ModelVerdict extends ModelTryKey {
  readonly answeredAt: Date | null
  readonly refusedAt: Date | null
}

/**
 * What is known about models no listing states: what traffic answered, and what was asked for once.
 * Repositories own SQL; this is the only file that knows `model_tries` is a table.
 */
export interface ModelTryRepository {
  /**
   * Per (account, model) since `since`: the newest attempt that produced tokens and the newest the
   * provider refused by the model's name (`refusedClass`, the row's `error_class`). Reads
   * `usage_records` along its (account, time) index, so it costs what those Accounts served.
   */
  verdictsSince(input: {
    readonly accountIds: readonly string[]
    readonly since: Date
    readonly refusedClass: string
  }): Promise<ModelVerdict[]>

  /**
   * Make each due now, unless it is already waiting its turn. One that answered before is proposed
   * again only because it is no longer listed, so it is asked for again.
   */
  propose(keys: readonly ModelTryKey[], now: Date): Promise<void>

  /** Those of `accountIds` whose turn has come, longest-waiting first. */
  due(accountIds: readonly string[], now: Date, limit: number): Promise<ModelTryRow[]>

  /**
   * Take one due row before its request is sent, and set when it may be asked for again. False when
   * another replica took it first. Written ahead of the request: a crash costs a wait, never a
   * second request.
   */
  claim(row: ModelTryRow, now: Date, nextTryAt: Date): Promise<boolean>

  /** Undo a claim whose request was never sent. Due again, behind every row already waiting. */
  release(row: ModelTryRow, now: Date): Promise<void>

  /** The model is listed: nothing is left to ask. */
  settle(key: ModelTryKey): Promise<void>

  /** The provider refused by name a model that answered before: ask again no sooner than this. */
  defer(key: ModelTryKey, nextTryAt: Date): Promise<void>

  /** Requests sent after `since`, over every Account. */
  sentSince(since: Date): Promise<number>
}

export function createModelTryRepository(db: Database): ModelTryRepository {
  const is = ({ accountId, modelId }: ModelTryKey) =>
    and(eq(modelTries.accountId, accountId), eq(modelTries.modelId, modelId))

  return {
    verdictsSince: async ({ accountIds, since, refusedClass }) => {
      if (accountIds.length === 0) return []
      const at = usageRecords.createdAt
      const answeredAt = sql<Date | null>`max(${at}) filter (
        where ${usageRecords.outcome} = 'success' and ${usageRecords.tokensOut} > 0
      )`.mapWith(at)
      const refusedAt = sql<Date | null>`max(${at}) filter (
        where ${usageRecords.errorClass} = ${refusedClass}
      )`.mapWith(at)
      const rows = await db
        .select({
          accountId: usageRecords.accountId,
          modelId: usageRecords.upstreamModel,
          answeredAt,
          refusedAt,
        })
        .from(usageRecords)
        .where(and(inArray(usageRecords.accountId, [...accountIds]), gt(at, since)))
        .groupBy(usageRecords.accountId, usageRecords.upstreamModel)
      return rows.flatMap(({ accountId, modelId, ...verdict }) =>
        accountId === null || modelId === null || !(verdict.answeredAt ?? verdict.refusedAt)
          ? []
          : [{ accountId, modelId, ...verdict }],
      )
    },

    propose: async (keys, now) => {
      if (keys.length === 0) return
      await db
        .insert(modelTries)
        .values(keys.map(({ accountId, modelId }) => ({ accountId, modelId, nextTryAt: now })))
        .onConflictDoUpdate({
          target: [modelTries.accountId, modelTries.modelId],
          set: { nextTryAt: now },
          setWhere: isNull(modelTries.nextTryAt),
        })
    },

    due: async (accountIds, now, limit) => {
      if (accountIds.length === 0 || limit <= 0) return []
      return db
        .select()
        .from(modelTries)
        .where(and(inArray(modelTries.accountId, [...accountIds]), lte(modelTries.nextTryAt, now)))
        .orderBy(asc(modelTries.nextTryAt), asc(modelTries.accountId), asc(modelTries.modelId))
        .limit(limit)
    },

    claim: async (row, now, nextTryAt) => {
      const claimed = await db
        .update(modelTries)
        .set({ tries: row.tries + 1, triedAt: now, nextTryAt })
        .where(and(is(row), eq(modelTries.tries, row.tries), lte(modelTries.nextTryAt, now)))
        .returning({ modelId: modelTries.modelId })
      return claimed.length > 0
    },

    release: async (row, now) => {
      await db
        .update(modelTries)
        .set({ tries: row.tries, triedAt: row.triedAt, nextTryAt: now })
        .where(is(row))
    },

    settle: async (key) => {
      await db.update(modelTries).set({ nextTryAt: null }).where(is(key))
    },

    defer: async ({ accountId, modelId }, nextTryAt) => {
      await db
        .insert(modelTries)
        .values({ accountId, modelId, nextTryAt })
        .onConflictDoUpdate({
          target: [modelTries.accountId, modelTries.modelId],
          set: { nextTryAt },
        })
    },

    sentSince: async (since) => {
      const [row] = await db
        .select({ sent: count() })
        .from(modelTries)
        .where(gt(modelTries.triedAt, since))
      return row?.sent ?? 0
    },
  }
}
