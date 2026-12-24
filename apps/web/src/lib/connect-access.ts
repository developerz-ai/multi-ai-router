import type { KeyScope } from "@multi-ai-router/core"
import { sortAccounts } from "./account-sort"
import type { KeyScopeInput } from "./api/router-keys"
import type { AccountView, PoolView } from "./api/types"
import { KEY_SCOPE_MAX_TARGETS, scopeInput } from "./key-scope"
import { providerDisplayName } from "./provider-display"
import { isVendAccount } from "./vend-status"

// What a person can grant a client on /connect, and the words for it. Pure: lists and ticks in,
// groups and sentences out.

export interface ConnectAccountGroup {
  readonly provider: string
  readonly name: string
  readonly accounts: readonly AccountView[]
}

/**
 * The accounts to choose from, by provider and by name. Not the Accounts page's grouping, which
 * leads with what is broken: here the order must hold still while somebody is ticking. A leased key
 * is left out, because only a pool can grant it (`services/leases/pool-access.ts`).
 */
export function connectAccountGroups(
  accounts: readonly AccountView[],
): readonly ConnectAccountGroup[] {
  const offered = accounts.filter((account) => !isVendAccount(account))
  return [...new Set(offered.map((account) => account.provider))]
    .map((provider) => ({
      provider,
      name: providerDisplayName(provider),
      accounts: sortAccounts(
        offered.filter((account) => account.provider === provider),
        "provider",
        0, // Only the "soonest" order reads the clock.
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** What a provider's checkbox shows for its accounts: `some` is the indeterminate state. */
export type Ticked = "none" | "some" | "all"

export function tickedOf(ids: readonly string[], selected: readonly string[]): Ticked {
  const count = ids.filter((id) => selected.includes(id)).length
  if (count === 0) return "none"
  return count === ids.length ? "all" : "some"
}

export function toggleOne(selected: readonly string[], id: string): readonly string[] {
  return selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]
}

/** The group's checkbox: unticks when every one is ticked, else ticks the ones that are not. */
export function toggleAll(selected: readonly string[], ids: readonly string[]): readonly string[] {
  if (tickedOf(ids, selected) === "all") return selected.filter((id) => !ids.includes(id))
  return [...selected, ...ids.filter((id) => !selected.includes(id))]
}

/** Why this choice cannot be approved yet, or null when it can. `chosen` names existing targets. */
export function accessBlocker(
  kind: KeyScope | null,
  chosen: readonly string[],
  pools: readonly PoolView[] = [],
): string | null {
  if (kind === null) return "Choose what it may use."
  const noun = kind === "pools" ? "pool" : "account"
  if (scopeInput(kind, chosen) === undefined) return `Choose at least one ${noun}.`
  if (chosen.length > KEY_SCOPE_MAX_TARGETS) {
    return `One key can name at most ${KEY_SCOPE_MAX_TARGETS} ${noun}s, and this is ${chosen.length}. Choose fewer${
      kind === "accounts" ? ", or a pool that holds them" : ""
    }.`
  }
  if (
    kind === "pools" &&
    pools.every((pool) => !chosen.includes(pool.id) || pool.members.length === 0)
  ) {
    return "There is no account in what you chose, so the key could never work. Choose a pool that has one."
  }
  return null
}

/** What is granted, as the end of "lol can use …". */
export function accessSummary(scope: KeyScopeInput): string {
  switch (scope.kind) {
    case "all":
      return "every account on this router"
    case "pools":
      return counted(scope.poolIds.length, "pool")
    case "accounts":
      return counted(scope.accountIds.length, "account")
  }
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}
