import { bindingReset } from "./account-card"
import { isCredentialRejected, isRoutableNow, needsOperator } from "./account-status"
import type { AccountView } from "./api/types"
import { parseInstant } from "./quota-windows"
import { describeLoginExpiry, isSubscriptionLogin } from "./subscription-login"

// The accounts page's card order. Pure: accounts, the chosen order and a clock in, a new array
// out. "Soonest back" is E's default (#557): the page reads top to bottom as "what needs me, then
// what comes back first".

export type AccountSort = "soonest" | "provider" | "name"

export const ACCOUNT_SORTS: readonly { readonly value: AccountSort; readonly label: string }[] = [
  { value: "soonest", label: "Soonest back" },
  { value: "provider", label: "Provider" },
  { value: "name", label: "Name" },
]

/** What the header says the page is sorted by, per order. */
export const SORT_PHRASE: Readonly<Record<AccountSort, string>> = {
  soonest: "sorted by when capacity comes back",
  provider: "sorted by routing order",
  name: "sorted by name",
}

/** The account serves nothing until somebody signs in again. */
export function needsSignIn(account: AccountView, nowMs: number): boolean {
  if (account.status === "needs_reauth") return true
  return (
    isSubscriptionLogin(account) &&
    account.status !== "disabled" &&
    describeLoginExpiry(account, nowMs).kind === "expired"
  )
}

/** No clock fixes it: out of credit, a refused credential, or a subscription login that is gone. */
export function needsPerson(account: AccountView, nowMs: number): boolean {
  return (
    needsOperator(account.status) || isCredentialRejected(account) || needsSignIn(account, nowMs)
  )
}

export interface NextBack {
  readonly atMs: number
  /** The router's guess, not the provider's statement — the UI marks it "~". */
  readonly estimated: boolean
}

/**
 * When this account's capacity next comes back, or null where no instant is known or none is
 * coming. Held accounts (cooling, or a spent window) answer with the *latest* hold — they route
 * again only once every one has cleared. Routable ones answer with the soonest window reset still
 * ahead, which is when their headroom next grows; an elapsed one is not a next event.
 */
export function nextBack(account: AccountView, nowMs: number): NextBack | null {
  if (account.status === "disabled" || needsPerson(account, nowMs)) return null
  const windows = account.availability?.quotaWindows ?? []
  if (!isRoutableNow(account.status, windows)) {
    const hold = bindingReset(
      account,
      windows.filter((window) => window.spent),
    )
    // An elapsed hold is overdue, not upcoming: no instant to promise until a probe reports.
    return hold.atMs === null || hold.atMs <= nowMs
      ? null
      : { atMs: hold.atMs, estimated: hold.source === "estimated" }
  }
  let soonest: NextBack | null = null
  for (const window of windows) {
    if (window.resetSource === "unknown") continue
    const atMs = parseInstant(window.resetsAt)
    if (atMs === null || atMs <= nowMs) continue
    if (soonest === null || atMs < soonest.atMs) {
      soonest = { atMs, estimated: window.resetSource === "estimated" }
    }
  }
  return soonest
}

export function nextBackMs(account: AccountView, nowMs: number): number | null {
  return nextBack(account, nowMs)?.atMs ?? null
}

/**
 * Rank buckets for Soonest back, lowest first. A lost login leads, as it does on Overview: one
 * sign-in brings the account back, and nothing else on the page is that cheap.
 */
function soonestRank(account: AccountView, nowMs: number): number {
  if (account.status === "disabled") return 5
  if (needsSignIn(account, nowMs)) return 0
  if (needsPerson(account, nowMs)) return 1
  if (nextBackMs(account, nowMs) !== null) return 2
  // Windows with no known reset still beat an account with no windows at all: something is
  // coming back there, just not on a stated clock.
  const held = !isRoutableNow(account.status, account.availability?.quotaWindows)
  return held || (account.availability?.quotaWindows?.length ?? 0) > 0 ? 3 : 4
}

const byLabel = (a: AccountView, b: AccountView) =>
  a.label.localeCompare(b.label, undefined, { sensitivity: "base" })

export function sortAccounts(
  accounts: readonly AccountView[],
  sort: AccountSort,
  nowMs: number,
): readonly AccountView[] {
  const sorted = [...accounts]
  switch (sort) {
    case "name":
      return sorted.sort(byLabel)
    case "provider":
      return sorted.sort((a, b) => a.priority - b.priority || byLabel(a, b))
    case "soonest": {
      const keyed = new Map(
        accounts.map((account) => [
          account.id,
          {
            rank: soonestRank(account, nowMs),
            at: nextBackMs(account, nowMs) ?? Number.POSITIVE_INFINITY,
          },
        ]),
      )
      const key = (account: AccountView) =>
        keyed.get(account.id) ?? { rank: 6, at: Number.POSITIVE_INFINITY }
      return sorted.sort((a, b) => {
        const ka = key(a)
        const kb = key(b)
        if (ka.rank !== kb.rank) return ka.rank - kb.rank
        if (ka.at !== kb.at) return ka.at - kb.at
        return byLabel(a, b)
      })
    }
  }
}
