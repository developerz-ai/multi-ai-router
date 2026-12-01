import { isCredentialRejected, isRoutableNow } from "./account-status"
import type { AccountView, ApiKeyView, PoolView } from "./api/types"
import { expiresSoon } from "./key-state"
import { describeLoginExpiry, isSubscriptionLogin } from "./subscription-login"

// Overview's attention inbox, pure half: what a person has to resolve, and the reach of each item.
//
// Urgent rows are exactly `needs_reauth` and `exhausted`, the two statuses the sidebar counts, so
// the red count cannot drift. Quiet rows are still serving but heading for a person: a window near
// its limit, a key nearing expiry, a subscription login inside its warn window, and a key the
// provider refused. Priority is one condition per account: the first matching kind wins, and the
// row disappears when that condition clears. An exhausted row carries no instant at all: it waits
// on money, not a clock.

export type AttentionKind =
  | "reauth"
  | "exhausted"
  | "rejected"
  | "expiring"
  | "nearLimit"
  | "keyExpiry"

export interface AttentionRow {
  readonly kind: AttentionKind
  readonly account: AccountView
  /** Counts toward the sidebar's red number. Reauth and exhausted only. */
  readonly urgent: boolean
  /** The words after the name. Never a countdown on an exhausted row. */
  readonly text: string
  readonly action: { readonly label: string; readonly href: string }
  /** Pools the account belongs to, in load order. Empty when it is in none. */
  readonly pools: readonly string[]
  /** Routable accounts in those pools, and across the whole fleet. */
  readonly routable: { readonly inPools: number; readonly total: number }
  /** Non-revoked, unexpired keys whose scope can reach the account. */
  readonly keyReach: number
}

/** Reading order: the two red kinds first, then the quiet ones by how soon they need a person. */
const ORDER: Readonly<Record<AttentionKind, number>> = {
  reauth: 0,
  exhausted: 1,
  rejected: 2,
  expiring: 3,
  nearLimit: 4,
  keyExpiry: 5,
}

const DAY_MS = 86_400_000
// Mirrors the 85% "tight" threshold on an Account card, so both surfaces turn amber together.
const NEAR_LIMIT = 0.85
const LOGIN_EXPIRY_MS = 7 * DAY_MS

export interface AttentionInput {
  readonly accounts: readonly AccountView[]
  readonly pools: readonly PoolView[]
  readonly keys: readonly ApiKeyView[]
  readonly nowMs: number
}

/**
 * Where each row's button lands. The Accounts screen owns the reconnect dialog and Re-check now,
 * the Keys screen the expiry list, and Pools the capacity view, so a row deep-links there instead
 * of growing a second copy of any flow.
 */
export function attentionHref(kind: AttentionKind, accountId: string): string {
  switch (kind) {
    case "exhausted":
      return `/accounts?recheck=${encodeURIComponent(accountId)}`
    case "rejected":
      return `/accounts?edit=${encodeURIComponent(accountId)}`
    case "keyExpiry":
      return "/keys"
    case "nearLimit":
      return "/pools"
    default:
      return `/accounts?reconnect=${encodeURIComponent(accountId)}`
  }
}

export function attentionRows(input: AttentionInput): readonly AttentionRow[] {
  const { accounts, pools, keys, nowMs } = input
  // No accounts means no inbox, whatever the other queries have answered. Return before
  // touching them: a shell may ask for the count before those queries have loaded.
  if (accounts.length === 0) return []
  const expiringKeys = keys.filter((key) => !key.revoked && keyExpiresSoon(key, nowMs))
  const fleetRoutable = accounts.filter((account) =>
    isRoutableNow(account.status, account.availability?.quotaWindows),
  ).length

  const rows: AttentionRow[] = []
  for (const account of accounts) {
    const kind = attentionKind(account, expiringKeys, nowMs)
    if (kind === null) continue
    const memberPools = pools.filter((pool) =>
      pool.members.some((member) => member.accountId === account.id),
    )
    const memberIds = new Set(memberPools.flatMap((pool) => pool.members.map((m) => m.accountId)))
    const inPools = accounts.filter(
      (candidate) =>
        memberIds.has(candidate.id) &&
        isRoutableNow(candidate.status, candidate.availability?.quotaWindows),
    ).length
    const reaching = expiringKeys.filter((key) =>
      keyScopeReaches(
        key,
        account.id,
        memberPools.map((pool) => pool.id),
      ),
    )
    const daysToKeyExpiry = Math.min(
      ...reaching.map((key) => Math.floor((Date.parse(key.expiresAt as string) - nowMs) / DAY_MS)),
    )
    rows.push(
      row(kind, account, nowMs, {
        pools: memberPools.map((pool) => pool.name),
        routable: { inPools, total: fleetRoutable },
        keyReach: reaching.length,
        keyExpiryDays: Number.isFinite(daysToKeyExpiry) ? daysToKeyExpiry : null,
      }),
    )
  }
  return rows.sort((a, b) => ORDER[a.kind] - ORDER[b.kind])
}

/** The red count: reauth plus exhausted, the same two statuses the sidebar counts. */
export function urgentCount(rows: readonly AttentionRow[]): number {
  return rows.filter((entry) => entry.urgent).length
}

function attentionKind(
  account: AccountView,
  expiringKeys: readonly ApiKeyView[],
  nowMs: number,
): AttentionKind | null {
  if (account.status === "needs_reauth") return "reauth"
  if (account.status === "exhausted") return "exhausted"
  if (isCredentialRejected(account)) return "rejected"
  if (account.status === "disabled") return null
  if (isSubscriptionLogin(account)) {
    const login = describeLoginExpiry(account, nowMs)
    if (login.kind === "expired") return "expiring"
    if (
      login.kind === "valid" &&
      (login.tone !== "neutral" ||
        (login.expiresAtMs !== null && login.expiresAtMs - nowMs <= LOGIN_EXPIRY_MS))
    ) {
      return "expiring"
    }
  }
  if (nearLimit(account)) return "nearLimit"
  if (expiringKeys.some((key) => keyScopeReaches(key, account.id))) return "keyExpiry"
  return null
}

function nearLimit(account: AccountView): boolean {
  return (account.availability?.quotaWindows ?? []).some(
    (window) => window.utilization !== null && window.utilization >= NEAR_LIMIT,
  )
}

function keyExpiresSoon(key: ApiKeyView, nowMs: number): boolean {
  return expiresSoon(key, nowMs)
}

/** Scope is an intersection: all, explicit account, or a pool with this account as a member. */
function keyScopeReaches(
  key: ApiKeyView,
  accountId: string,
  poolIds: readonly string[] = [],
): boolean {
  const scope = key.scope
  if (scope.kind === "all") return true
  if (scope.accountIds.includes(accountId)) return true
  return scope.kind === "pools" && scope.poolIds.some((id) => poolIds.includes(id))
}

interface Details {
  readonly pools: readonly string[]
  readonly routable: AttentionRow["routable"]
  readonly keyReach: number
  readonly keyExpiryDays: number | null
}

function row(
  kind: AttentionKind,
  account: AccountView,
  nowMs: number,
  details: Details,
): AttentionRow {
  const href = attentionHref(kind, account.id)
  const base = { kind, account, ...details }
  switch (kind) {
    case "reauth":
      return {
        ...base,
        urgent: true,
        text: "login expired",
        action: { label: "Reconnect", href },
      }
    case "exhausted":
      return {
        ...base,
        urgent: true,
        text: "out of credit · needs top-up, no reset is coming",
        action: { label: "Re-check", href },
      }
    case "rejected":
      return {
        ...base,
        urgent: false,
        text: "the provider refused the key · rotate it",
        action: { label: "Edit key", href },
      }
    case "expiring":
      return {
        ...base,
        urgent: false,
        text: expiringText(account, nowMs),
        action: { label: "Reconnect", href },
      }
    case "nearLimit": {
      const highest = Math.max(
        ...(account.availability?.quotaWindows ?? [])
          .map((window) => window.utilization)
          .filter((value): value is number => value !== null),
      )
      return {
        ...base,
        urgent: false,
        text: `a quota window is ${Math.round(highest * 100)}% used`,
        action: { label: "View pools", href },
      }
    }
    case "keyExpiry":
      return {
        ...base,
        urgent: false,
        text: keyExpiryText(details.keyExpiryDays),
        action: { label: "View keys", href },
      }
  }
}

function keyExpiryText(days: number | null): string {
  if (days === null) return "a router key expires soon"
  if (days <= 0) return "a router key expires today"
  return `a router key expires in ${days} day${days === 1 ? "" : "s"}`
}

/** The quiet login row keeps the subscription warning's own sentence, lower-cased into the row. */
function expiringText(account: AccountView, nowMs: number): string {
  const login = describeLoginExpiry(account, nowMs)
  if (login.kind === "expired") return "login tokens gone · reconnect before the next request"
  return login.text.charAt(0).toLowerCase() + login.text.slice(1)
}
