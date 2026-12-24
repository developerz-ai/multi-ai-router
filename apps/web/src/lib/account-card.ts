import type { ResetSource } from "@multi-ai-router/core"
import { hasSpentWindow, isCredentialRejected } from "./account-status"
import type { AccountView, QuotaWindowView } from "./api/types"
import { formatAbsolute, formatCost, formatDate } from "./format"
import {
  formatUtilization,
  orderedQuotaWindows,
  parseInstant,
  quotaWindowLabel,
} from "./quota-windows"
import { formatDuration, resetQualifier } from "./reset-countdown"
import { describeLoginExpiry, isSubscriptionLogin } from "./subscription-login"
import { TOP_UP_HINT } from "./top-up"
import { liveWindows } from "./window-liveness"

// An account card's headline, decided here rather than in a template. Pure: an account, one
// provider fact and a clock in, words out — so "an exhausted card never counts down" is a unit
// test against a fixed clock, not a hope about JSX.

export type HeroKind = "routable" | "cooling" | "topup" | "reauth" | "disabled"

export interface AccountHero {
  readonly kind: HeroKind
  /** The big line: "2h 9m", "Needs top-up", "Login expired", "38% left". */
  readonly headline: string
  /** The sentence under it: when and why, in words. */
  readonly detail: string
  /** True only when the headline is a running countdown. Never for `topup`. */
  readonly countdown: boolean
  /**
   * The trust tag beside a reset instant. Reported is the quiet default and carries none, so the
   * tag appears exactly where the operator should doubt the number.
   */
  readonly trust: "estimated" | "unknown" | null
  /** Routable, but a window is at 85%+ — the headline reads amber before anything is spent. */
  readonly tight: boolean
}

/** At or past this share of a window, a routable card's next event reads amber. */
const TIGHT_UTILIZATION = 0.85

export interface HeroInput {
  readonly account: AccountView
  /** The login is gone and the provider has a sign-in to offer (`isLoginLost`). */
  readonly loginLost: boolean
}

export function describeHero(input: HeroInput, nowMs: number): AccountHero {
  const { account } = input
  // Checked first, on purpose: no clock fixes it, so nothing below may print one.
  if (account.status === "exhausted") {
    return {
      kind: "topup",
      headline: "Needs top-up",
      detail: `Out of credit, with no reset to wait for. ${TOP_UP_HINT}`,
      countdown: false,
      trust: null,
      tight: false,
    }
  }
  if (account.status === "disabled") {
    return {
      kind: "disabled",
      headline: "Disabled",
      detail: "Turned off by the operator. Enable brings it back.",
      countdown: false,
      trust: null,
      tight: false,
    }
  }
  if (isCredentialRejected(account)) {
    return reauth("Key rejected", "key rejected — rotate it in Edit")
  }
  if (input.loginLost) return reauth("Login expired", "Reconnect to restore it.")
  if (account.status === "needs_reauth") {
    return reauth("Credential refused", "rotate the key in Edit")
  }

  const windows = orderedQuotaWindows(account.availability?.quotaWindows ?? [])
  if (account.status === "cooling_down" || hasSpentWindow(windows)) {
    return cooling(account, windows, nowMs)
  }
  // Only readings still describing the present decide the next hour (`liveWindows`).
  return headroom(liveWindows(windows, nowMs), nowMs)
}

function reauth(headline: string, detail: string): AccountHero {
  return { kind: "reauth", headline, detail, countdown: false, trust: null, tight: false }
}

export interface Binding {
  readonly atMs: number | null
  readonly source: ResetSource
}

/**
 * The instant the account is back: the *latest* of everything holding it — the breaker's own
 * reset and every spent window's — because it routes again only once all of them have cleared.
 */
export function bindingReset(account: AccountView, spent: readonly QuotaWindowView[]): Binding {
  const holds: Binding[] = spent.map((window) => ({
    atMs: parseInstant(window.resetsAt),
    source: window.resetSource,
  }))
  if (account.status === "cooling_down") {
    holds.push({
      atMs: parseInstant(account.availability?.resetsAt ?? null),
      source: account.availability?.resetSource ?? "unknown",
    })
  }
  // One unknown hold makes the whole answer unknown: a known instant beside it would be a promise.
  const unknown = holds.find((hold) => hold.atMs === null || hold.source === "unknown")
  if (unknown !== undefined || holds.length === 0) return { atMs: null, source: "unknown" }
  const atMs = Math.max(...holds.map((hold) => hold.atMs ?? 0))
  // Of the holds tied for that instant, a guess outranks a statement: the tag must not vanish
  // because the reported one happened to be listed first.
  const tied = holds.filter((hold) => hold.atMs === atMs)
  const source = tied.some((hold) => hold.source === "estimated")
    ? "estimated"
    : "provider-reported"
  return { atMs, source }
}

function cooling(
  account: AccountView,
  windows: readonly QuotaWindowView[],
  nowMs: number,
): AccountHero {
  const spent = windows.filter((window) => window.spent)
  const reason =
    spent.length > 0
      ? `${spent.map((window) => quotaWindowLabel(window.window)).join(" + ")} window spent${
          account.status === "active" ? " — not routable" : ""
        }, comes back on its own`
      : "rate limited, comes back on its own"
  const binding = bindingReset(account, spent)

  if (binding.atMs === null) {
    return {
      kind: "cooling",
      headline: "Unknown",
      detail: `No reset reported — will retry with backoff · ${reason}`,
      countdown: false,
      trust: "unknown",
      tight: false,
    }
  }
  const trust = resetQualifier(binding.source) === "estimated" ? "estimated" : null
  const remaining = binding.atMs - nowMs
  if (remaining <= 0) {
    return {
      kind: "cooling",
      headline: "Reset due",
      // The clock passing says nothing about whether a probe has run, so none is claimed.
      detail: `was due at ${formatAbsolute(binding.atMs)} · ${reason}`,
      countdown: false,
      trust,
      tight: false,
    }
  }
  return {
    kind: "cooling",
    headline: formatDuration(remaining),
    detail: `back at ${formatAbsolute(binding.atMs)} · ${reason}`,
    countdown: true,
    trust,
    tight: false,
  }
}

/** A window that has a reading. */
export type ReadWindow = QuotaWindowView & { readonly utilization: number }

/** The window with the least headroom, or null where none has a reading. */
export function tightestWindow(windows: readonly QuotaWindowView[]): ReadWindow | null {
  return windows
    .filter((window): window is ReadWindow => window.utilization !== null)
    .reduce<ReadWindow | null>(
      (worst, window) =>
        worst === null || window.utilization > worst.utilization ? window : worst,
      null,
    )
}

/** A capped key's dollars left and its cap, in words; null for a window that has no cap. */
export function spendCapLeft(
  window: ReadWindow,
): { readonly left: string; readonly limit: string } | null {
  const limitUsd = window.limitUsd ?? null
  if (window.window !== "spend_limit" || limitUsd === null) return null
  return {
    left: formatCost(Math.max(0, limitUsd * (1 - window.utilization))),
    limit: formatCost(limitUsd),
  }
}

/**
 * Routable: the window with the least headroom decides the next hour, so its reset is the next
 * event — a countdown, with the headroom under it. No stated reset keeps the headroom as the
 * headline: a countdown to an instant nobody reported would be a promise.
 */
function headroom(windows: readonly QuotaWindowView[], nowMs: number): AccountHero {
  const binding = tightestWindow(windows)
  if (binding === null) {
    return {
      kind: "routable",
      headline: "Routable",
      detail: windows.length > 0 ? "No window reading yet." : "Serving requests now.",
      countdown: false,
      trust: null,
      tight: false,
    }
  }
  const tight = binding.utilization >= TIGHT_UTILIZATION
  const cap = spendCapLeft(binding)
  if (cap !== null) return spendCapHero(cap, binding, nowMs, tight)
  const label = quotaWindowLabel(binding.window)
  const left = `${formatUtilization(Math.max(0, 1 - binding.utilization))} left`
  const resetsAtMs = binding.resetSource === "unknown" ? null : parseInstant(binding.resetsAt)
  if (resetsAtMs === null || resetsAtMs <= nowMs) {
    return {
      kind: "routable",
      headline: left,
      detail: `of the ${label} window, the tightest one.`,
      countdown: false,
      trust: null,
      tight,
    }
  }
  return {
    kind: "routable",
    headline: formatDuration(resetsAtMs - nowMs),
    detail: `until ${label} resets at ${formatAbsolute(resetsAtMs)} · ${left}`,
    countdown: true,
    trust: binding.resetSource === "estimated" ? "estimated" : null,
    tight,
  }
}

/**
 * A capped key (OpenRouter's per-key `limit`, #597): what is left of the cap in dollars, big, and
 * the cap and its reset under it. The dollars are the provider's own (cap times unspent share), so
 * no qualifier; a cap with no reset says so, because then only a person raises it.
 */
function spendCapHero(
  cap: { readonly left: string; readonly limit: string },
  window: QuotaWindowView,
  nowMs: number,
  tight: boolean,
): AccountHero {
  const resetsAtMs = window.resetSource === "unknown" ? null : parseInstant(window.resetsAt)
  const when =
    resetsAtMs === null || resetsAtMs <= nowMs
      ? "never resets"
      : `resets ${formatAbsolute(resetsAtMs)}`
  return {
    kind: "routable",
    headline: cap.left,
    detail: `left of the ${cap.limit} key limit · ${when}`,
    countdown: false,
    trust: null,
    tight,
  }
}

/**
 * An operator-chosen name broken into the pieces a line may wrap between: after `-`, `_`, `.`,
 * `/` and `:`. Browsers wrap after a hyphen on their own but not after the others, and a mono
 * name with no break opportunity is what forces a mid-letter break or a clipped card.
 */
export function labelSegments(label: string): readonly string[] {
  return label.match(/[^-_./:]*[-_./:]+|[^-_./:]+$/g) ?? [label]
}

export interface LoginFact {
  readonly text: string
  readonly title: string
  readonly tone: "neutral" | "warn" | "danger"
}

/**
 * "login 21d" — a subscription's remaining login, the deadline that needs a browser. An exhausted
 * card prints the date instead of a countdown: nothing on it may read as "wait and it comes back".
 */
export function loginFact(account: AccountView, nowMs: number): LoginFact | null {
  if (!isSubscriptionLogin(account)) return null
  const login = describeLoginExpiry(account, nowMs)
  if (login.kind === "expired") return null
  if (login.expiresAtMs === null) {
    return { text: "login expiry unknown", title: login.text, tone: "neutral" }
  }
  const title = `${login.text} · ${formatAbsolute(login.expiresAtMs)}`
  const estimated = login.source === "estimated" ? " (estimated)" : ""
  if (account.status === "exhausted") {
    const until = formatDate(new Date(login.expiresAtMs).toISOString())
    return { text: `login until ${until}${estimated}`, title, tone: login.tone }
  }
  return { text: `login ${login.countdown ?? "renewal due"}${estimated}`, title, tone: login.tone }
}
