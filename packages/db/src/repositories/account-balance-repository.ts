import { and, eq, gt, inArray, max } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { type AccountBalanceRow, accountBalances } from "../schema/account-balances"
import { accounts } from "../schema/accounts"

export type { AccountBalanceRow } from "../schema/account-balances"

/** One currency of a provider's balance reading, as `replaceSnapshot` stores it. */
export interface AccountBalanceAmount {
  readonly currency: string
  readonly available: number
}

/**
 * The prepaid balance snapshot per account. Repositories own SQL; this file is the only place that
 * knows `account_balances` is a table. Written by `balance_read` alone.
 */
export interface AccountBalanceRepository {
  listForAccounts(ids: readonly string[]): Promise<AccountBalanceRow[]>
  /**
   * Each read account's last `fetched_at`, one entry per account: what `balance_read` orders its
   * batch by. Takes no id list, so no fleet size can push it past a bind-parameter limit.
   */
  lastFetchedAt(): Promise<ReadonlyMap<string, Date>>
  /**
   * Replaces one account's snapshot with the reading taken at `fetchedAt`: every currency it names
   * is written, every currency it does not is dropped, so a currency the provider stopped stating
   * cannot linger beside fresh ones. Returns `false` and writes nothing when the account is gone or
   * already holds a newer reading (another replica's) — the fresher clock wins, never a mix of two.
   */
  replaceSnapshot(
    accountId: string,
    amounts: readonly AccountBalanceAmount[],
    fetchedAt: Date,
  ): Promise<boolean>
}

export function createAccountBalanceRepository(db: DatabaseExecutor): AccountBalanceRepository {
  return {
    listForAccounts: async (ids) => {
      if (ids.length === 0) return []
      return db
        .select()
        .from(accountBalances)
        .where(inArray(accountBalances.accountId, [...new Set(ids)]))
        .orderBy(accountBalances.accountId, accountBalances.currency)
    },

    lastFetchedAt: async () => {
      const rows = await db
        .select({ accountId: accountBalances.accountId, fetchedAt: max(accountBalances.fetchedAt) })
        .from(accountBalances)
        .groupBy(accountBalances.accountId)
      return new Map(
        rows.flatMap((row) => (row.fetchedAt === null ? [] : [[row.accountId, row.fetchedAt]])),
      )
    },

    replaceSnapshot: async (accountId, amounts, fetchedAt) =>
      db.transaction(async (tx) => {
        // The account row lock serializes two replicas' writes for one account, and a deleted
        // account answers no row instead of a foreign-key error.
        const owner = await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.id, accountId))
          .for("update")
        if (owner.length === 0) return false
        const newer = await tx
          .select({ accountId: accountBalances.accountId })
          .from(accountBalances)
          .where(
            and(eq(accountBalances.accountId, accountId), gt(accountBalances.fetchedAt, fetchedAt)),
          )
          .limit(1)
        if (newer.length > 0) return false

        await tx.delete(accountBalances).where(eq(accountBalances.accountId, accountId))
        if (amounts.length > 0)
          await tx
            .insert(accountBalances)
            .values(amounts.map((amount) => ({ accountId, ...amount, fetchedAt })))
        return true
      }),
  }
}
