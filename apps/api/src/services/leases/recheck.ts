import type { AccountRepository, AccountRow } from "@multi-ai-router/db"
import { providerIsVend } from "../../providers"
import type { RecheckResult, RecheckService } from "../accounts/recheck"
import { type AdminResult, ok } from "../admin/result"

/**
 * "Re-check now" for a key-vending account. The inference re-check publishes a recovery probe —
 * which for a vend account would be an inference request against a platform that serves none — so
 * a vend account never takes that path. Its re-check is the operator saying "try it again": a
 * stored `exhausted` or a rate-limit cooldown is cleared to ready, and the next app to hit the wall
 * reports it back. A `needs_reauth` key stays parked: only a new key clears it (rule "every gate
 * needs an exit").
 */

export interface VendRecheckDeps {
  readonly accounts: Pick<AccountRepository, "findById" | "list">
  /** Clears `exhausted` or a cooldown, announced. Whether it was `exhausted`. */
  readonly clear: (accountId: string) => Promise<boolean>
  readonly now: () => Date
}

/** The inference re-check, with vend accounts routed around it. */
export function withVendRecheck(inner: RecheckService, deps: VendRecheckDeps): RecheckService {
  const vendRecheck = async (row: AccountRow): Promise<RecheckResult> => {
    const cleared = await deps.clear(row.id)
    const at = deps.now().toISOString()
    return {
      accountId: row.id,
      lastCheckedAt: at,
      nextAllowedAt: at,
      rechecked: true,
      ...(cleared ? { clearedStatus: "exhausted" as const } : {}),
    }
  }

  return {
    recheck: async (accountId, source) => {
      const row = await deps.accounts.findById(accountId)
      if (row !== undefined && providerIsVend(row.provider)) return ok(await vendRecheck(row))
      return inner.recheck(accountId, source)
    },
    recheckAll: async (): Promise<AdminResult<readonly RecheckResult[]>> => {
      const results = await inner.recheckAll()
      if (!results.ok) return results
      const vend = (await deps.accounts.list({})).filter((row) => providerIsVend(row.provider))
      const vended: RecheckResult[] = []
      for (const row of vend) vended.push(await vendRecheck(row))
      return ok([...results.value, ...vended])
    },
  }
}

/** The account reads the inference re-check sees: every account but the vended ones. */
export function inferenceAccounts(
  accounts: Pick<AccountRepository, "list" | "findById">,
): Pick<AccountRepository, "list" | "findById"> {
  return {
    ...accounts,
    list: async (filter) =>
      (await accounts.list(filter)).filter((row) => !providerIsVend(row.provider)),
  }
}
