import type { LeaseReportState } from "@multi-ai-router/core"
import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { type AccountRow, accounts } from "../schema/accounts"
import { apiKeys } from "../schema/api-keys"
import { type KeyLeaseRow, keyLeases } from "../schema/key-leases"
import { deleteOldestBatch } from "./bounded-delete"
import { lockVendMembers } from "./vend-account-repository"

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

/** A lease and the account behind it, read in one statement. */
export interface LeasedAccount {
  readonly lease: KeyLeaseRow
  readonly account: AccountRow
}

/**
 * Key-vending leases. Repositories own SQL; this file is the only place that knows `key_leases` is
 * a table. A lease is *active* while `released_at IS NULL AND expires_at > now`, and every write
 * that needs an active lease says so in its `WHERE`, so two racing calls cannot both win.
 */
/** What one pool-exclusive issue may do while it holds the pool's lock (`issueExclusive`). */
export interface ExclusiveIssueScope {
  /** The pool's vend accounts — status and sealed key — as of inside the lock. */
  vendMembers(): Promise<AccountRow[]>
  activeCounts(accountIds: readonly string[], now: Date): Promise<ReadonlyMap<string, number>>
  heldSince(routerKeyId: string, accountId: string, since: Date): Promise<boolean>
  issue(input: IssueLeaseInput): Promise<KeyLeaseRow>
}

export interface KeyLeaseRepository {
  issue(input: IssueLeaseInput): Promise<KeyLeaseRow>
  /**
   * Runs `run` in one transaction holding a per-pool advisory lock, so two concurrent issues on
   * one pool read the lease counts and insert one after the other — never both onto the account
   * that looked least busy. Every read that decides the lease (members, counts, pin history) runs
   * on `scope`, inside the lock, so a key parked or re-keyed before the lock is never handed out
   * stale. Only `scope` statements run inside: the transaction holds one connection.
   */
  issueExclusive<T>(poolId: string, run: (scope: ExclusiveIssueScope) => Promise<T>): Promise<T>
  /** Whether this router key held a lease on this account issued at or after `since`. */
  heldSince(routerKeyId: string, accountId: string, since: Date): Promise<boolean>
  /** Fenced to the key: another key's lease reads as absent. */
  findForKey(id: string, routerKeyId: string): Promise<KeyLeaseRow | undefined>
  /**
   * {@link findForKey} with its account, as of one instant. Replacing the account's key ends its
   * leases in the same transaction, so while the lease reads active the account beside it holds the
   * key the lease handed out.
   */
  findLeasedAccount(id: string, routerKeyId: string): Promise<LeasedAccount | undefined>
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

const active = (now: Date) => and(isNull(keyLeases.releasedAt), gt(keyLeases.expiresAt, now))

/** When a lease ended at `now` ended: one already past its expiry ended then. */
const endedAt = (now: Date) => sql`least(${keyLeases.expiresAt}, ${now.toISOString()}::timestamptz)`

/**
 * Ends every lease on the account, inside the transaction that replaces its key. One that has only
 * run out too: a renew that started before it did could otherwise revive it on the new key.
 */
export async function endAccountLeases(
  executor: DatabaseExecutor,
  accountId: string,
  now: Date,
): Promise<void> {
  await executor
    .update(keyLeases)
    .set({ releasedAt: endedAt(now) })
    .where(and(eq(keyLeases.accountId, accountId), isNull(keyLeases.releasedAt)))
}

function issueWith(executor: DatabaseExecutor) {
  return async (input: IssueLeaseInput): Promise<KeyLeaseRow> => {
    const rows = await executor.insert(keyLeases).values(input).returning()
    const row = rows[0]
    if (row === undefined) throw new Error("key_leases insert returned no row")
    return row
  }
}

function heldSinceWith(executor: DatabaseExecutor) {
  return async (routerKeyId: string, accountId: string, since: Date): Promise<boolean> => {
    const rows = await executor
      .select({ id: keyLeases.id })
      .from(keyLeases)
      .where(
        and(
          eq(keyLeases.routerKeyId, routerKeyId),
          eq(keyLeases.accountId, accountId),
          gte(keyLeases.issuedAt, since),
        ),
      )
      .limit(1)
    return rows.length > 0
  }
}

function activeCountsWith(executor: DatabaseExecutor) {
  return async (accountIds: readonly string[], now: Date): Promise<Map<string, number>> => {
    if (accountIds.length === 0) return new Map()
    const rows = await executor
      .select({ accountId: keyLeases.accountId, leases: count() })
      .from(keyLeases)
      .where(and(inArray(keyLeases.accountId, [...new Set(accountIds)]), active(now)))
      .groupBy(keyLeases.accountId)
    return new Map(rows.map((row) => [row.accountId, row.leases]))
  }
}

export function createKeyLeaseRepository(db: DatabaseExecutor): KeyLeaseRepository {
  const held = (holder: LeaseHolder) =>
    and(eq(keyLeases.id, holder.id), eq(keyLeases.routerKeyId, holder.routerKeyId))

  return {
    issue: issueWith(db),

    issueExclusive: (poolId, run) =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`key_leases:${poolId}`}, 0))`,
        )
        return run({
          vendMembers: () => lockVendMembers(tx, poolId),
          activeCounts: activeCountsWith(tx),
          heldSince: heldSinceWith(tx),
          issue: issueWith(tx),
        })
      }),

    heldSince: heldSinceWith(db),

    findForKey: async (id, routerKeyId) => {
      const rows = await db
        .select()
        .from(keyLeases)
        .where(and(eq(keyLeases.id, id), eq(keyLeases.routerKeyId, routerKeyId)))
        .limit(1)
      return rows[0]
    },

    findLeasedAccount: async (id, routerKeyId) => {
      const rows = await db
        .select({ lease: keyLeases, account: accounts })
        .from(keyLeases)
        .innerJoin(accounts, eq(accounts.id, keyLeases.accountId))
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
      await db
        .update(keyLeases)
        .set({ releasedAt: endedAt(holder.now) })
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

    activeCounts: activeCountsWith(db),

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
      const ranOut = and(isNull(keyLeases.releasedAt), lte(keyLeases.expiresAt, now))
      const batch = db.select({ id: keyLeases.id }).from(keyLeases).where(ranOut).limit(limit)
      const rows = await db
        .update(keyLeases)
        .set({ releasedAt: sql`${keyLeases.expiresAt}` })
        // Asked again of the row itself: a renew may have committed while this waited for it.
        .where(and(inArray(keyLeases.id, batch), ranOut))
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
