import type { AccountStatus } from "@multi-ai-router/core"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { type AccountRow, accounts } from "../schema/accounts"
import { poolMembers } from "../schema/pools"

/** The one provider id whose accounts are vended rather than routed. */
const VEND_PROVIDER = "generic-key"

/** An app's verdict on the key it leased: `authMaterial` is that key, still sealed. */
export interface ParkVendAccountInput {
  readonly id: string
  readonly authMaterial: string | null
  /** The statuses the verdict may overwrite; `disabled` is the operator's and never one of them. */
  readonly from: readonly AccountStatus[]
  readonly to: AccountStatus
  readonly now: Date
}

/**
 * Key-vending (`generic-key`) accounts. These accounts are kept out of the warm routing
 * catalog entirely (`services/catalog/load.ts`), so the lease service reads them here instead —
 * a lease is a durable write anyway, and is not the inference critical path.
 */
export interface VendAccountRepository {
  /** The pool's vend members, in the pool's declared order (priority, then join time). */
  listForPool(poolId: string): Promise<AccountRow[]>
  /** Every vend account, oldest first: what `vend_refill` walks. */
  listAll(): Promise<AccountRow[]>
  /**
   * Moves the status while the account still holds the key the verdict is about. `undefined`: the
   * key was replaced, or the row held a status outside `from`.
   */
  park(input: ParkVendAccountInput): Promise<AccountRow | undefined>
}

function vendMembers(executor: DatabaseExecutor, poolId: string) {
  return executor
    .select({ account: accounts })
    .from(poolMembers)
    .innerJoin(accounts, eq(accounts.id, poolMembers.accountId))
    .where(and(eq(poolMembers.poolId, poolId), eq(accounts.provider, VEND_PROVIDER)))
    .orderBy(asc(poolMembers.priority), asc(poolMembers.createdAt))
}

/**
 * The pool's vend members inside `tx`, their rows share-locked until it ends: a re-key waits for the
 * lease being issued on the old key, and so ends that lease too (`endAccountLeases`).
 */
export async function lockVendMembers(tx: DatabaseExecutor, poolId: string): Promise<AccountRow[]> {
  const rows = await vendMembers(tx, poolId).for("share", { of: accounts })
  return rows.map((row) => row.account)
}

export function createVendAccountRepository(db: DatabaseExecutor): VendAccountRepository {
  return {
    listForPool: async (poolId) => (await vendMembers(db, poolId)).map((row) => row.account),

    listAll: () =>
      db
        .select()
        .from(accounts)
        .where(eq(accounts.provider, VEND_PROVIDER))
        .orderBy(asc(accounts.createdAt)),

    park: async ({ id, authMaterial, from, to, now }) => {
      const rows = await db
        .update(accounts)
        .set({ status: to, updatedAt: now })
        .where(
          and(
            eq(accounts.id, id),
            sql`${accounts.authMaterial} is not distinct from ${authMaterial}`,
            inArray(accounts.status, [...from]),
          ),
        )
        .returning()
      return rows[0]
    },
  }
}
