import { and, asc, eq } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { type AccountRow, accounts } from "../schema/accounts"
import { poolMembers } from "../schema/pools"

/** The one provider id whose accounts are vended rather than routed. */
const VEND_PROVIDER = "generic-key"

/**
 * Reads of key-vending (`generic-key`) accounts. These accounts are kept out of the warm routing
 * catalog entirely (`services/catalog/load.ts`), so the lease service reads them here instead —
 * a lease is a durable write anyway, and is not the inference critical path.
 */
export interface VendAccountRepository {
  /** The pool's vend members, in the pool's declared order (priority, then join time). */
  listForPool(poolId: string): Promise<AccountRow[]>
  /** Every vend account, oldest first: what `vend_refill` walks. */
  listAll(): Promise<AccountRow[]>
}

/** The pool's vend members on `executor` — the pool or a locked transaction (`issueExclusive`). */
export async function listVendMembers(
  executor: DatabaseExecutor,
  poolId: string,
): Promise<AccountRow[]> {
  const rows = await executor
    .select({ account: accounts })
    .from(poolMembers)
    .innerJoin(accounts, eq(accounts.id, poolMembers.accountId))
    .where(and(eq(poolMembers.poolId, poolId), eq(accounts.provider, VEND_PROVIDER)))
    .orderBy(asc(poolMembers.priority), asc(poolMembers.createdAt))
  return rows.map((row) => row.account)
}

export function createVendAccountRepository(db: DatabaseExecutor): VendAccountRepository {
  return {
    listForPool: (poolId) => listVendMembers(db, poolId),

    listAll: () =>
      db
        .select()
        .from(accounts)
        .where(eq(accounts.provider, VEND_PROVIDER))
        .orderBy(asc(accounts.createdAt)),
  }
}
