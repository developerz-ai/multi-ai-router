import type { ModelContextSource, ModelListingSource, ModelReasoning } from "@multi-ai-router/core"
import { and, asc, eq, inArray, max, ne, notInArray, sql } from "drizzle-orm"
import type { Database } from "../client"
import {
  type ModelCatalogRow,
  modelCatalog,
  modelCatalogAttempts,
  type NewModelCatalogRow,
} from "../schema/model-catalog"

/**
 * Repositories own SQL. This file is the only place that knows `model_catalog` and
 * `model_catalog_attempts` are tables.
 *
 * One Account's catalog is replaced as a set, never patched row by row, for the same reason the
 * price table is (`price-override-repository.ts`): a listing applied statement by statement is
 * briefly half-applied, and half a catalog is a router that appears to have lost models it still
 * serves. Replacement is also what lets a model *leave* — an upsert-only refresh would accumulate
 * ids the upstream stopped listing until the table described a router that no longer existed.
 */
export interface ModelCatalogRepository {
  /**
   * Replace one Account's catalog. Empty input clears it, which is the honest record of an upstream
   * that now lists nothing — this table describes, it does not gate, so an empty catalog costs an
   * Account no traffic.
   *
   * `keepAnswered` leaves the `answered` rows the new set does not name: they were learned because
   * the listing is silent about them, so its silence is no reason to drop them.
   */
  replaceForAccount(
    accountId: string,
    rows: readonly ModelCatalogEntry[],
    refreshedAt: Date,
    options?: { readonly keepAnswered?: boolean },
  ): Promise<void>

  /** List a model that answered a request. A row the listing itself wrote stands as it is. */
  addAnswered(accountId: string, row: ModelCatalogEntry, answeredAt: Date): Promise<void>

  /**
   * Take `answered` rows off again and return the ids that went. The Account's other rows are
   * stamped in the same step: every warm store reloads an Account only when its newest
   * `refreshed_at` moves, and a delete alone can leave it standing.
   */
  removeAnswered(accountId: string, modelIds: readonly string[], at: Date): Promise<string[]>

  /** One Account's rows, by model. What the warm store reads when that Account's age moved. */
  listForAccount(accountId: string): Promise<ModelCatalogRow[]>

  /**
   * The newest `refreshed_at` per Account. Accounts with no catalog at all are **absent** rather
   * than carrying a null date, because "never refreshed" and "refreshed and found nothing" are
   * different facts and the sweep orders on the difference.
   *
   * An aggregate rather than a read of the rows: the sweep and the warm store need one timestamp
   * per Account, and the full table runs to thousands of rows once an aggregator-shaped upstream is
   * in it.
   */
  lastRefreshedAt(): Promise<readonly AccountCatalogAge[]>

  /**
   * The per-account attempt bookkeeping: every account the sweep asked without a write — a
   * failed or skipped refresh — with when it was last asked. An account never asked in vain is
   * **absent** rather than carrying a null date, the same shape as {@link lastRefreshedAt}:
   * "never attempted" and "attempted at T" are different facts and the sweep orders on the
   * difference.
   */
  lastAttemptedAt(): Promise<readonly AccountCatalogAttempt[]>

  /**
   * Record that `accountId` was asked for a refresh at `attemptedAt` and the ask wrote nothing.
   * Monotonic: ticks are independent, so an attempt can arrive after a newer one, and the stored
   * timestamp — the sweep's ordering — must never move backwards.
   */
  recordAttempt(accountId: string, attemptedAt: Date): Promise<void>

  /**
   * Forget an account's attempt row, after the sweep's refresh wrote. Absent-safe: the usual
   * success path has nothing recorded, and clearing nothing is the correct no-op.
   */
  clearAttempt(accountId: string): Promise<void>
}

export interface AccountCatalogAge {
  readonly accountId: string
  readonly refreshedAt: Date
}

export interface AccountCatalogAttempt {
  readonly accountId: string
  readonly attemptedAt: Date
}

export interface ModelCatalogEntry {
  /** Upstream-side id. Already trimmed by the caller; the primary key makes that a rule. */
  readonly modelId: string
  readonly contextTokens: number | null
  readonly maxOutputTokens: number | null
  /** Null exactly when both numbers are null. */
  readonly contextSource: ModelContextSource | null
  /** Which voice listed the row. */
  readonly listingSource: ModelListingSource
  /** What an alias row resolves to; null for a concrete id. */
  readonly resolvedModel: string | null
  /** The listing's word on thinking modes. Absent where it said nothing. */
  readonly reasoning?: ModelReasoning
}

export type { ModelCatalogRow }

function values(accountId: string, row: ModelCatalogEntry, refreshedAt: Date): NewModelCatalogRow {
  return {
    accountId,
    modelId: row.modelId,
    contextTokens: row.contextTokens,
    maxOutputTokens: row.maxOutputTokens,
    contextSource: row.contextSource,
    listingSource: row.listingSource,
    resolvedModel: row.resolvedModel,
    reasoning: row.reasoning ?? null,
    refreshedAt,
  }
}

export function createModelCatalogRepository(db: Database): ModelCatalogRepository {
  return {
    // Upsert the listing and delete only what left it, rather than delete-all + insert: a sweep
    // that re-lists the same models is then an in-place (HOT-eligible, no PK churn) update
    // instead of a dead tuple and a fresh index entry per model per refresh (prod: 13k inserts
    // and 13k deletes for 22 live rows).
    replaceForAccount: (accountId, rows, refreshedAt, options) =>
      db.transaction(async (tx) => {
        const listed = rows.map((row) => row.modelId)
        await tx
          .delete(modelCatalog)
          .where(
            and(
              eq(modelCatalog.accountId, accountId),
              listed.length === 0 ? undefined : notInArray(modelCatalog.modelId, listed),
              options?.keepAnswered === true
                ? ne(modelCatalog.listingSource, "answered")
                : undefined,
            ),
          )
        if (rows.length === 0) return
        await tx
          .insert(modelCatalog)
          .values(rows.map((row) => values(accountId, row, refreshedAt)))
          .onConflictDoUpdate({
            target: [modelCatalog.accountId, modelCatalog.modelId],
            set: {
              contextTokens: sql`excluded.context_tokens`,
              maxOutputTokens: sql`excluded.max_output_tokens`,
              contextSource: sql`excluded.context_source`,
              listingSource: sql`excluded.listing_source`,
              resolvedModel: sql`excluded.resolved_model`,
              reasoning: sql`excluded.reasoning`,
              refreshedAt: sql`excluded.refreshed_at`,
            },
          })
      }),

    addAnswered: async (accountId, row, answeredAt) => {
      await db
        .insert(modelCatalog)
        .values(values(accountId, row, answeredAt))
        .onConflictDoNothing()
    },

    removeAnswered: (accountId, modelIds, at) =>
      db.transaction(async (tx) => {
        if (modelIds.length === 0) return []
        const gone = await tx
          .delete(modelCatalog)
          .where(
            and(
              eq(modelCatalog.accountId, accountId),
              eq(modelCatalog.listingSource, "answered"),
              inArray(modelCatalog.modelId, [...modelIds]),
            ),
          )
          .returning({ modelId: modelCatalog.modelId })
        // Not the other `answered` rows: theirs is the time each model answered, which a later
        // refusal is compared with.
        if (gone.length > 0)
          await tx
            .update(modelCatalog)
            .set({ refreshedAt: at })
            .where(
              and(
                eq(modelCatalog.accountId, accountId),
                ne(modelCatalog.listingSource, "answered"),
              ),
            )
        return gone.map((row) => row.modelId)
      }),

    listForAccount: (accountId) =>
      db
        .select()
        .from(modelCatalog)
        .where(eq(modelCatalog.accountId, accountId))
        .orderBy(asc(modelCatalog.modelId)),

    lastRefreshedAt: () =>
      db
        .select({
          accountId: modelCatalog.accountId,
          refreshedAt: max(modelCatalog.refreshedAt),
        })
        .from(modelCatalog)
        .groupBy(modelCatalog.accountId)
        // `max` over a non-null column within a group is never null, but Drizzle types it nullable
        // because SQL says an aggregate over zero rows is. A GROUP BY emits no empty groups, so the
        // filter is the type's cost, not a code path.
        .then((rows) =>
          rows.flatMap((row) =>
            row.refreshedAt === null
              ? []
              : [{ accountId: row.accountId, refreshedAt: row.refreshedAt }],
          ),
        ),

    lastAttemptedAt: () =>
      db
        .select({
          accountId: modelCatalogAttempts.accountId,
          attemptedAt: modelCatalogAttempts.lastAttemptedAt,
        })
        .from(modelCatalogAttempts)
        .orderBy(asc(modelCatalogAttempts.accountId)),

    recordAttempt: async (accountId, attemptedAt) => {
      await db
        .insert(modelCatalogAttempts)
        .values({ accountId, lastAttemptedAt: attemptedAt })
        .onConflictDoUpdate({
          target: modelCatalogAttempts.accountId,
          // GREATEST, not assignment: ticks are independent, so an attempt can land after a
          // newer one, and this column is the ordering — a late-arriving older attempt must
          // never move the timestamp backwards and push an account to the front of a batch it
          // was just asked in.
          set: {
            lastAttemptedAt: sql`greatest(${modelCatalogAttempts.lastAttemptedAt}, excluded.last_attempted_at)`,
          },
        })
    },

    clearAttempt: async (accountId) => {
      // Absent-safe: deleting a row that is not there is the correct no-op — rows exist only for
      // accounts asked in vain, so the usual success clears nothing.
      await db.delete(modelCatalogAttempts).where(eq(modelCatalogAttempts.accountId, accountId))
    },
  }
}
