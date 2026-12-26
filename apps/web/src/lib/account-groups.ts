import type { AccountStatus } from "@multi-ai-router/core"
import {
  type AccountSort,
  type NextBack,
  needsSignIn,
  nextBack,
  sortAccounts,
} from "./account-sort"
import {
  isCredentialRejected,
  isRoutableNow,
  needsOperator,
  STATUS_DISPLAY_ORDER,
} from "./account-status"
import type { AccountView, PoolView } from "./api/types"
import { providerDisplayName } from "./provider-display"
import { describeLoginExpiry, isLoginExpiringSoon, isSubscriptionLogin } from "./subscription-login"

// The accounts page, grouped. Pure: accounts and a clock in, ordered sections out.
//
// Pooling is the product — six Claude subscriptions side by side is the normal fleet — so the
// list is read per provider, and the providers are ordered by what the operator has to *do*:
// the group with a lost login comes first, then one with another account no clock will fix, then
// the biggest fleet.

export interface ProviderGroup {
  readonly provider: string
  readonly name: string
  readonly accounts: readonly AccountView[]
  /** Routable *right now* — status allows it and no quota window is spent. */
  readonly routable: number
  /** How many need a human: `exhausted`, `needs_reauth`, a refused key, or a login that is gone. */
  readonly attention: number
  /** The least healthy status in the group, in lifecycle order (`active` … `disabled`). */
  readonly worst: AccountStatus
  /** Soonest subscription-login expiry among still-valid logins, epoch ms. Null where none. */
  readonly nextLoginExpiryMs: number | null
  /** Subscription accounts whose login is gone — the queue "Reconnect all" walks. */
  readonly reconnectable: readonly AccountView[]
  /** Logins still working but inside the warn window — the queue "Reconnect expiring" walks. */
  readonly expiring: readonly AccountView[]
  /**
   * When the soonest held account (cooling, or a spent window) is back, and whether that instant
   * is an estimate. Null where none
   * is held or none states an instant: routable and needs-a-person accounts are not "coming back".
   */
  readonly nextBack: NextBack | null
}

/**
 * The pools any of these accounts belongs to, by name, in the pools' own order. The accounts
 * read carries no membership — the pools read does — so the join is made here, once, from the
 * two lists the page already holds.
 */
export function poolNamesFor(
  pools: readonly PoolView[],
  accounts: readonly Pick<AccountView, "id">[],
): readonly string[] {
  const ids = new Set(accounts.map((account) => account.id))
  return pools
    .filter((pool) => pool.members.some((member) => ids.has(member.accountId)))
    .map((pool) => pool.name)
}

/**
 * Members routable *right now*. A member row carries status but no quota windows, so the windows
 * come from the accounts read; an active member with a spent window is not capacity.
 */
export function routablePoolMembers(
  pool: Pick<PoolView, "members">,
  accounts: readonly AccountView[],
): number {
  const byId = new Map(accounts.map((account) => [account.id, account]))
  return pool.members.filter((member) =>
    isRoutableNow(member.status, byId.get(member.accountId)?.availability?.quotaWindows),
  ).length
}

export function groupAccountsByProvider(
  accounts: readonly AccountView[],
  nowMs: number,
  sort: AccountSort = "provider",
): readonly ProviderGroup[] {
  const byProvider = new Map<string, AccountView[]>()
  for (const account of accounts) {
    const bucket = byProvider.get(account.provider)
    if (bucket === undefined) byProvider.set(account.provider, [account])
    else bucket.push(account)
  }

  return [...byProvider.entries()]
    .map(([provider, members]) => describeGroup(provider, members, nowMs, sort))
    .sort((a, b) => urgency(a, nowMs) - urgency(b, nowMs) || compareSizes(a, b))
}

/** A lost login, then anything else that needs a person, then the rest. */
function urgency(group: ProviderGroup, nowMs: number): number {
  if (group.accounts.some((account) => needsSignIn(account, nowMs))) return 0
  return group.attention > 0 ? 1 : 2
}

function describeGroup(
  provider: string,
  members: readonly AccountView[],
  nowMs: number,
  sort: AccountSort,
): ProviderGroup {
  let nextLoginExpiryMs: number | null = null
  const reconnectable: AccountView[] = []
  const expiring: AccountView[] = []
  let attention = 0

  for (const account of members) {
    if (needsOperator(account.status) || isCredentialRejected(account)) attention += 1
    if (!isSubscriptionLogin(account) || account.status === "disabled") continue
    const login = describeLoginExpiry(account, nowMs)
    if (login.kind === "expired") {
      reconnectable.push(account)
      // Counted once: a `needs_reauth` subscription is already in `attention`.
      if (!needsOperator(account.status)) attention += 1
    } else if (login.expiresAtMs !== null) {
      if (isLoginExpiringSoon(account, nowMs)) expiring.push(account)
      nextLoginExpiryMs =
        nextLoginExpiryMs === null
          ? login.expiresAtMs
          : Math.min(nextLoginExpiryMs, login.expiresAtMs)
    }
  }

  return {
    provider,
    name: providerDisplayName(provider),
    accounts: sortAccounts(members, sort, nowMs),
    routable: members.filter((account) =>
      isRoutableNow(account.status, account.availability?.quotaWindows),
    ).length,
    attention,
    worst: worstStatus(members),
    nextLoginExpiryMs,
    reconnectable,
    expiring,
    nextBack: soonestBack(members, nowMs),
  }
}

function soonestBack(members: readonly AccountView[], nowMs: number): NextBack | null {
  let soonest: NextBack | null = null
  for (const account of members) {
    if (isRoutableNow(account.status, account.availability?.quotaWindows)) continue
    const back = nextBack(account, nowMs)
    if (back === null || back.atMs <= nowMs) continue
    if (soonest === null || back.atMs < soonest.atMs) soonest = back
  }
  return soonest
}

/** The bigger fleet first, then a stable name order so the page does not reshuffle. */
function compareSizes(a: ProviderGroup, b: ProviderGroup): number {
  if (a.accounts.length !== b.accounts.length) return b.accounts.length - a.accounts.length
  return a.name.localeCompare(b.name)
}

const STATUS_RANK: ReadonlyMap<AccountStatus, number> = new Map(
  STATUS_DISPLAY_ORDER.map((status, index) => [status, index]),
)

/**
 * Lifecycle order, not severity: `disabled` ranks last because the operator chose it, and a
 * group of switched-off accounts is not a group in trouble.
 */
function worstStatus(members: readonly AccountView[]): AccountStatus {
  let worst: AccountStatus = "active"
  let worstRank = -1
  for (const account of members) {
    if (account.status === "disabled") continue
    const rank = STATUS_RANK.get(account.status) ?? 0
    if (rank > worstRank) {
      worst = account.status
      worstRank = rank
    }
  }
  return worstRank === -1 && members.length > 0 ? "disabled" : worst
}
