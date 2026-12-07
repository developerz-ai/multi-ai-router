import type { LeaseReportState } from "@multi-ai-router/core"
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { accounts } from "../schema/accounts"
import { apiKeys } from "../schema/api-keys"
import { type KeyLeaseRow, keyLeases } from "../schema/key-leases"
import { deleteOldestBatch } from "./bounded-delete"

export type { KeyLeaseRow } from "../schema/key-leases"

/** One lease as the console lists it: names, never the credential (the table holds none). */
export interface KeyLeaseListRow extends KeyLeaseRow {
  readonly accountLabel: string
  readonly routerKeyName: string
}

export interface IssueLeaseInput {
  readonly poolId: string
  readonly accountId: string
  readonly routerKeyId: string
  readonly issuedAt: Date
  readonly expiresAt: Date
}

/** The holder of a lease: every write below is fenced to the router key that took it. */
export interface LeaseHolder {
  readonly id: string
  readonly routerKeyId: string
  readonly now: Date
}

/**
 * Key-vending leases. Repositories own SQL; this file is the only place that knows `key_leases` is
 * a table. A lease is *active* while `released_at IS NULL AND expires_at > now`, and every write
 * that needs an active lease says so in its `WHERE`, so two racing calls cannot both win.
 */
export interface KeyLeaseRepository {
  issue(input: IssueLeaseInput): Promise<KeyLeaseRow>
  /** Fenced to the key: another key's lease reads as absent. */
  findForKey(id: string, routerKeyId: string): Promise<KeyLeaseRow | undefined>
  /** Moves an active lease's expiry. `undefined`: no such active lease for this key. */
  renew(holder: LeaseHolder, expiresAt: Date): Promise<KeyLeaseRow | undefined>
  /** Ends a lease early. Idempotent: an ended one keeps its first `released_at`. */
  release(holder: LeaseHolder): Promise<void>
  /** Records the app's report and ends the lease, in one statement. Active leases only. */
  report(
    holder: LeaseHolder,
    state: LeaseReportState,
    detail: string | null,
  ): Promise<KeyLeaseRow | undefined>
  /** Active leases per account, for the selection's "fewest leases" order. */
  activeCounts(accountIds: readonly string[], now: Date): Promise<ReadonlyMap<string, number>>
  /** Newest first, with the account label and key name joined in. */
  listForPool(poolId: string, limit: number): Promise<KeyLeaseListRow[]>
  /** `lease_sweep`: stamps a bounded batch of expired leases `released_at = expires_at`. */
  releaseExpired(now: Date, limit: number): Promise<number>
  /** `lease_sweep`: deletes a bounded batch of ended leases issued before `cutoff`. */
  deleteEndedBefore(cutoff: Date, limit: number): Promise<number>
}

export function createKeyLeaseRepository(db: DatabaseExecutor): KeyLeaseRepository {
  const active = (now: Date) => and(isNull(keyLeases.releasedAt), gt(keyLeases.expiresAt, now))
  const held = (holder: LeaseHolder) =>
    and(eq(keyLeases.id, holder.id), eq(keyLeases.routerKeyId, holder.routerKeyId))

  return {
    issue: async (input) => {
      const rows = await db.insert(keyLeases).values(input).returning()
      const row = rows[0]
      if (row === undefined) throw new Error("key_leases insert returned no row")
      return row
    },

    findForKey: async (id, routerKeyId) => {
      const rows = await db
        .select()
        .from(keyLeases)
        .where(and(eq(keyLeases.id, id), eq(keyLeases.routerKeyId, routerKeyId)))
        .limit(1)
      return rows[0]
    },

    renew: async (holder, expiresAt) => {
      const rows = await db
        .update(keyLeases)
        .set({ expiresAt })
        .where(and(held(holder), active(holder.now)))
        .returning()
      return rows[0]
    },

    release: async (holder) => {
      // An already-expired lease ends at its expiry, not at the release call.
      await db
        .update(keyLeases)
        .set({
          releasedAt: sql`least(${keyLeases.expiresAt}, ${holder.now.toISOString()}::timestamptz)`,
        })
        .where(and(held(holder), isNull(keyLeases.releasedAt)))
    },

    report: async (holder, state, detail) => {
      const rows = await db
        .update(keyLeases)
        .set({ reportedState: state, reportedAt: holder.now, detail, releasedAt: holder.now })
        .where(and(held(holder), active(holder.now)))
        .returning()
      return rows[0]
    },

    activeCounts: async (accountIds, now) => {
      if (accountIds.length === 0) return new Map()
      const rows = await db
        .select({ accountId: keyLeases.accountId, leases: count() })
        .from(keyLeases)
        .where(and(inArray(keyLeases.accountId, [...new Set(accountIds)]), active(now)))
        .groupBy(keyLeases.accountId)
      return new Map(rows.map((row) => [row.accountId, row.leases]))
    },

    listForPool: (poolId, limit) =>
      db
        .select({
          id: keyLeases.id,
          poolId: keyLeases.poolId,
          accountId: keyLeases.accountId,
          routerKeyId: keyLeases.routerKeyId,
          issuedAt: keyLeases.issuedAt,
          expiresAt: keyLeases.expiresAt,
          releasedAt: keyLeases.releasedAt,
          reportedState: keyLeases.reportedState,
          reportedAt: keyLeases.reportedAt,
          detail: keyLeases.detail,
          accountLabel: accounts.label,
          routerKeyName: apiKeys.name,
        })
        .from(keyLeases)
        .innerJoin(accounts, eq(accounts.id, keyLeases.accountId))
        .innerJoin(apiKeys, eq(apiKeys.id, keyLeases.routerKeyId))
        .where(eq(keyLeases.poolId, poolId))
        .orderBy(desc(keyLeases.issuedAt))
        .limit(limit),

    releaseExpired: async (now, limit) => {
      const batch = db
        .select({ id: keyLeases.id })
        .from(keyLeases)
        .where(and(isNull(keyLeases.releasedAt), lte(keyLeases.expiresAt, now)))
        .limit(limit)
      const rows = await db
        .update(keyLeases)
        .set({ releasedAt: sql`${keyLeases.expiresAt}` })
        .where(inArray(keyLeases.id, batch))
        .returning({ id: keyLeases.id })
      return rows.length
    },

    deleteEndedBefore: (cutoff, limit) =>
      deleteOldestBatch({
        db,
        table: keyLeases,
        id: keyLeases.id,
        agedBy: keyLeases.issuedAt,
        cutoff,
        limit,
        narrowedBy: isNotNull(keyLeases.releasedAt),
      }),
  }
}
