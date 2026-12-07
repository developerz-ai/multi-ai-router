import type { AccountStatus, LeaseReportState, ProviderId } from "@multi-ai-router/core"
import type { PoolView } from "./api/types"
import type { LeaseView, VendAccountStatus, VendState } from "./api/vend"
import { formatAbsolute } from "./format"
import { formatDuration, NEEDS_TOPUP } from "./reset-countdown"

// Key vending, presentation half. Pure: rows and `nowMs` in, words out.
//
// A vend account's state is the account lifecycle under one other name — `ready` is what
// `active` means for a key that is leased rather than proxied — so it reuses the account status
// presentation (dot colour, the `cooling_down` ≠ `exhausted` rule) instead of inventing a second.

/** The one provider whose accounts are leased, never routed. Pools and the overview read it. */
export const VEND_PROVIDER: ProviderId = "generic-key"

export function isVendAccount(account: { readonly provider: string }): boolean {
  return account.provider === VEND_PROVIDER
}

/** A pool with at least one vend member gets the Key vending section. */
export function isVendPool(pool: Pick<PoolView, "members">): boolean {
  return pool.members.some(isVendAccount)
}

/** The account status a vend state is drawn as. */
export function vendStateStatus(state: VendState): AccountStatus {
  return state === "ready" ? "active" : state
}

const STATE_LABEL: Readonly<Record<VendState, string>> = {
  ready: "Ready",
  cooling_down: "Cooling down",
  exhausted: "Exhausted",
  needs_reauth: "Key rejected",
  disabled: "Disabled",
}

export function vendStateLabel(state: VendState): string {
  return STATE_LABEL[state]
}

export type VendResetKind = "countdown" | "due" | "unknown" | "needs_topup" | "none"

export interface VendReset {
  readonly kind: VendResetKind
  readonly text: string
  /** Absolute instant beside the countdown; null wherever there is no instant to name. */
  readonly atMs: number | null
}

/**
 * When the account leases again. Only `cooling_down` has a clock: an exhausted key waits for a
 * top-up (the refill probe or a re-check notices it), never for a countdown.
 */
export function describeVendReset(row: VendAccountStatus, nowMs: number): VendReset {
  switch (row.state) {
    case "exhausted":
      return { kind: "needs_topup", text: NEEDS_TOPUP.text, atMs: null }
    case "needs_reauth":
      return { kind: "none", text: "Rotate the key in Accounts", atMs: null }
    case "ready":
    case "disabled":
      return { kind: "none", text: "—", atMs: null }
    case "cooling_down": {
      const atMs = row.resetAt === undefined ? Number.NaN : Date.parse(row.resetAt)
      if (Number.isNaN(atMs)) return { kind: "unknown", text: "Reset unknown", atMs: null }
      const remaining = atMs - nowMs
      if (remaining <= 0) return { kind: "due", text: "Reset due — re-checking", atMs }
      return { kind: "countdown", text: `in ${formatDuration(remaining)}`, atMs }
    }
  }
}

/** The absolute half of a reset, in the console's one spelling of an instant. */
export function vendResetAbsolute(reset: VendReset): string | null {
  return reset.atMs === null ? null : formatAbsolute(reset.atMs)
}

export function formatLeaseCount(count: number): string {
  return count === 1 ? "1 active lease" : `${count} active leases`
}

/** The last balance the refill probe read. Null is "no probe", never a zero. */
export function formatVendBalance(balance: number | null | undefined): string {
  if (balance === undefined || balance === null || !Number.isFinite(balance)) return "—"
  return balance.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

const REPORTED_LABEL: Readonly<Record<LeaseReportState, string>> = {
  exhausted: "exhausted",
  rate_limited: "rate limited",
  invalid: "invalid key",
}

/** A state this build does not know is shown as sent, never dropped. */
export function leaseReportedLabel(state: LeaseView["reportedState"]): string {
  if (state === null) return "—"
  return Object.hasOwn(REPORTED_LABEL, state) ? REPORTED_LABEL[state as LeaseReportState] : state
}

/**
 * Ready vend accounts out of all of them — the pool header's "routable" figure counts inference
 * candidates, and a vend account is never one.
 */
export function vendReadySummary(rows: readonly VendAccountStatus[]): string {
  const ready = rows.filter((row) => row.state === "ready").length
  return `${ready} of ${rows.length} ready`
}
