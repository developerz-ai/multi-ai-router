import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { accountRecoveries } from "../schema/account-recoveries"
import { type AccountRow, accounts } from "../schema/accounts"
import type { AccountObservation } from "./account-lifecycle-types"

export interface BackgroundAccountSubject
  extends Pick<AccountObservation, "lifecycleVersion" | "authMaterial"> {
  readonly provider: AccountRow["provider"]
  readonly configDir: string | null
}
export interface IdleAccountQuery {
  readonly before: Date
  readonly limit: number
  /**
   * Only what the caller can probe. Any other account is never stamped used, so it would sit at
   * the head of every batch (`nulls first`) and starve the accounts the probe exists for.
   */
  readonly providers: readonly AccountRow["provider"][]
  /** Only accounts behind this one: the last the caller took, so its next batch moves on. */
  readonly after?: Pick<AccountRow, "id" | "lastUsedAt"> | undefined
}
/**
 * Only a recovery that may still have a call on the wire holds background work off: an `issued`
 * permit, or a `failed`/`uncertain` attempt inside its own `next_allowed_at`. A `pending` row has
 * nothing in flight and only advances when a live request demands the account, so gating on it
 * starved the credential keepalive of an account no key routes to until its login went cold
 * (prod, 2026-10-07: `due:1 skipped:1` every tick for three days).
 */
function eligible() {
  return and(
    eq(accounts.status, "active"),
    sql`not exists (select 1 from ${accountRecoveries} where ${accountRecoveries.accountId} = ${accounts.id} and (${accountRecoveries.state} = 'issued' or (${accountRecoveries.state} in ('failed', 'uncertain') and ${accountRecoveries.nextAllowedAt} > now())))`,
  )
}
/** Behind the cursor in `last_used_at asc nulls first, id asc`. */
function behind({ lastUsedAt, id }: NonNullable<IdleAccountQuery["after"]>) {
  return lastUsedAt === null
    ? or(isNotNull(accounts.lastUsedAt), gt(accounts.id, id))
    : or(
        gt(accounts.lastUsedAt, lastUsedAt),
        and(eq(accounts.lastUsedAt, lastUsedAt), gt(accounts.id, id)),
      )
}
/** These reads are background-only; no transaction remains open through a provider call. */
export function createBackgroundAccountEligibility(db: DatabaseExecutor) {
  return {
    readEligibleBackgroundAccount: async (
      id: string,
      expected: BackgroundAccountSubject,
    ): Promise<AccountRow | undefined> => {
      const [row] = await db
        .select()
        .from(accounts)
        .where(
          and(
            eq(accounts.id, id),
            eligible(),
            eq(accounts.lifecycleVersion, expected.lifecycleVersion),
            eq(accounts.provider, expected.provider),
            sql`${accounts.authMaterial} is not distinct from ${expected.authMaterial}`,
            sql`${accounts.configDir} is not distinct from ${expected.configDir}`,
          ),
        )
      return row
    },
    findIdle: async ({
      before,
      limit,
      providers,
      after,
    }: IdleAccountQuery): Promise<AccountRow[]> => {
      if (!Number.isSafeInteger(limit) || limit < 1) return []
      return db
        .select()
        .from(accounts)
        .where(
          and(
            eligible(),
            inArray(accounts.provider, [...providers]),
            or(isNull(accounts.lastUsedAt), lt(accounts.lastUsedAt, before)),
            after === undefined ? undefined : behind(after),
          ),
        )
        .orderBy(sql`${accounts.lastUsedAt} asc nulls first`, asc(accounts.id))
        .limit(limit)
    },
  }
}
