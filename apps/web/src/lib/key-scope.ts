import type { KeyScope } from "@multi-ai-router/core"
import { isRoutableNow } from "./account-status"
import type { KeyScopeInput } from "./api/router-keys"
import type { AccountView, KeyScopeView, PoolView } from "./api/types"
import { credentialOf } from "./subscription-login"

// Which accounts a router key can actually reach. Pure — a scope, the pools and the accounts in,
// the reachable set out — and the mirror of the one rule the router enforces: candidates are
// always pool members ∩ key scope (CLAUDE.md non-negotiable 6). Nothing here widens.

/** How many pools or accounts one key may name: `TARGET_IDS` in `services/keys/schemas.ts`. */
export const KEY_SCOPE_MAX_TARGETS = 100

/** The scope a form's choice makes, or undefined while the choice names nothing. Never widens. */
export function scopeInput(kind: KeyScope, targets: readonly string[]): KeyScopeInput | undefined {
  if (kind === "all") return { kind }
  if (targets.length === 0) return undefined
  return kind === "pools" ? { kind, poolIds: targets } : { kind, accountIds: targets }
}

/** The same choice in the shape a stored key has, to preview what it would reach. */
export function scopeView(kind: KeyScope, targets: readonly string[]): KeyScopeView {
  return {
    kind,
    poolIds: kind === "pools" ? targets : [],
    accountIds: kind === "accounts" ? targets : [],
  }
}

/** The ids a key's scope resolves to. `all` reaches every account the router holds. */
export function reachableAccountIds(
  scope: KeyScopeView,
  pools: readonly PoolView[],
  accounts: readonly AccountView[],
): ReadonlySet<string> {
  if (scope.kind === "all") return new Set(accounts.map((account) => account.id))
  if (scope.kind === "accounts") return new Set(scope.accountIds)
  const ids = new Set<string>()
  for (const pool of pools) {
    if (!scope.poolIds.includes(pool.id)) continue
    for (const member of pool.members) ids.add(member.accountId)
  }
  return ids
}

/** True when at least one reachable account satisfies the predicate. */
export function scopeReaches(
  scope: KeyScopeView,
  pools: readonly PoolView[],
  accounts: readonly AccountView[],
  predicate: (account: AccountView) => boolean,
): boolean {
  const ids = reachableAccountIds(scope, pools, accounts)
  return accounts.some((account) => ids.has(account.id) && predicate(account))
}

/**
 * The two counts an operator needs before trusting a key: how many accounts its scope reaches at
 * all, and how many of those could serve the next request. Built on `reachableAccountIds`, so
 * `total` is the same set the candidates come from and the console cannot disagree with
 * `filterCandidates` (CLAUDE.md non-negotiable 6: the router's own intersection).
 *
 * `routable` uses `isRoutableNow`, not the status alone: an active Claude sub at 100% of its
 * five-hour window is green on every status list and answers 429, so counting it would make the
 * card promise capacity the router will not route to. Zero routable against a nonzero total is
 * the pre-save warning, in both the card and the form.
 */
export interface ScopeReachCounts {
  readonly total: number
  readonly routable: number
}

export function scopeReachCounts(
  scope: KeyScopeView,
  pools: readonly PoolView[],
  accounts: readonly AccountView[],
): ScopeReachCounts {
  const ids = reachableAccountIds(scope, pools, accounts)
  let routable = 0
  for (const account of accounts) {
    if (!ids.has(account.id)) continue
    // Not `hasCredential`: a subscription's login lives in the CLI's directory and a local endpoint
    // needs no credential, so both read false while they serve. A provider that needs a key has one:
    // the API refuses to store such an account without it (`credential_required`).
    if (credentialOf(account)?.present === false) continue
    if (isRoutableNow(account.status, account.availability?.quotaWindows)) routable += 1
  }
  return { total: ids.size, routable }
}
