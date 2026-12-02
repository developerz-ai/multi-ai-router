import { isCredentialRejected } from "./account-status"
import type { AccountView } from "./api/types"
import { describeLoginExpiry, isSubscriptionLogin } from "./subscription-login"
import { TOP_UP_DETAIL, TOP_UP_LABEL } from "./top-up"

// Overview's attention rows, pure half: one row per account only a person can bring back.
//
// Two tiers. **Urgent** rows are exactly the statuses `needsOperator` names — `needs_reauth` and
// `exhausted` — so their count is the sidebar's red Overview count for the same list, by
// construction rather than by two filters agreeing. **Quiet** rows are the ones still serving but
// heading for a person: a subscription login inside its warn window (or whose tokens are gone
// before a request has noticed), and a key the provider refused, which routing re-tests on a timer
// but no clock fixes. They share the row's shape and never the red.
//
// An exhausted row carries no instant at all: it is waiting on money, not a clock.

export type AttentionKind = "reauth" | "exhausted" | "rejected" | "expiring"

export interface AttentionRow {
  readonly kind: AttentionKind
  readonly account: AccountView
  /** Counts toward the sidebar's red number. Reauth and exhausted only. */
  readonly urgent: boolean
  /** The words after the name. Never a countdown on an exhausted row. */
  readonly text: string
  readonly action: {
    readonly label: string
    readonly href: string
    /** Read after the account in the button's accessible name, when the label alone undersells it. */
    readonly detail?: string
  }
}

/** Reading order: the two red kinds first, reauth before exhausted, then the quiet ones. */
const ORDER: Readonly<Record<AttentionKind, number>> = {
  reauth: 0,
  exhausted: 1,
  rejected: 2,
  expiring: 3,
}

/**
 * Where each row's button lands. The Accounts screen owns the reconnect dialog and Re-check now,
 * so the row deep-links there by account id instead of growing a second copy of either flow. There
 * is no billing integration: the operator pays at the provider, then re-checks, so the button
 * says Top up and its accessible name says the re-check it leads to.
 */
export function attentionHref(kind: AttentionKind, accountId: string): string {
  const param = kind === "exhausted" ? "recheck" : kind === "rejected" ? "edit" : "reconnect"
  return `/accounts?${param}=${encodeURIComponent(accountId)}`
}

export function attentionRows(
  accounts: readonly AccountView[],
  nowMs: number,
): readonly AttentionRow[] {
  const rows: AttentionRow[] = []
  for (const account of accounts) {
    const kind = attentionKind(account, nowMs)
    if (kind !== null) rows.push(row(kind, account, nowMs))
  }
  return rows.sort((a, b) => ORDER[a.kind] - ORDER[b.kind])
}

/** The red count: reauth plus exhausted, the same two statuses the sidebar counts. */
export function urgentCount(rows: readonly AttentionRow[]): number {
  return rows.filter((entry) => entry.urgent).length
}

function attentionKind(account: AccountView, nowMs: number): AttentionKind | null {
  if (account.status === "needs_reauth") return "reauth"
  if (account.status === "exhausted") return "exhausted"
  if (isCredentialRejected(account)) return "rejected"
  if (account.status === "disabled" || !isSubscriptionLogin(account)) return null
  const login = describeLoginExpiry(account, nowMs)
  if (login.kind === "expired") return "expiring"
  return login.kind === "valid" && login.tone !== "neutral" ? "expiring" : null
}

function row(kind: AttentionKind, account: AccountView, nowMs: number): AttentionRow {
  const href = attentionHref(kind, account.id)
  switch (kind) {
    case "reauth":
      return { kind, account, urgent: true, text: "login expired", action: reconnect(href) }
    case "exhausted":
      return {
        kind,
        account,
        urgent: true,
        text: "out of credit · needs top-up, no reset is coming",
        action: { label: TOP_UP_LABEL, href, detail: TOP_UP_DETAIL },
      }
    case "rejected":
      return {
        kind,
        account,
        urgent: false,
        text: "the provider refused the key · rotate it",
        action: { label: "Edit key", href },
      }
    case "expiring":
      return {
        kind,
        account,
        urgent: false,
        text: expiringText(account, nowMs),
        action: reconnect(href),
      }
  }
}

function reconnect(href: string): AttentionRow["action"] {
  return { label: "Reconnect", href }
}

/** The quiet login row keeps the subscription warning's own sentence, lower-cased into the row. */
function expiringText(account: AccountView, nowMs: number): string {
  const login = describeLoginExpiry(account, nowMs)
  if (login.kind === "expired") return "login tokens gone · reconnect before the next request"
  return login.text.charAt(0).toLowerCase() + login.text.slice(1)
}
