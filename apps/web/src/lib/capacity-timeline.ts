import type { QuotaWindowKind } from "@multi-ai-router/core"
import { needsPerson } from "./account-sort"
import { isCredentialRejected, isRoutableNow } from "./account-status"
import type { AccountView, QuotaWindowView } from "./api/types"
import { accountEvent, type NextEvent } from "./overview-events"
import { heldUntil, isHeld, isSubscription, windowUsed } from "./overview-runway"
import { providerDisplayName } from "./provider-display"
import { parseInstant, quotaWindowLabel } from "./quota-windows"
import { credentialOf, subscriptionBadge } from "./subscription-login"
import { liveWindows } from "./window-liveness"

// The capacity timeline's lanes, pure half: one lane per ACCOUNT (five Claude subs are five
// lanes), grouped by provider. Pure: list and `nowMs` in; positions are the axis module's job.
//
// The out lanes are decided here, before any bar is built, so no stale window can leak a clock
// onto them: an exhausted lane has no bars, no reset tick and no next event, and says it needs a
// top-up; a reauth lane has no windows at all, because nothing about them is known until the
// login is back.

export type LaneKind = "windows" | "exhausted" | "reauth" | "metered" | "disabled"

export interface LaneBar {
  readonly window: QuotaWindowKind
  /** "5h", "7d", "7d Opus": which window this bar is, since the week row may be a per-model one. */
  readonly label: string
  /** When the window opened: its reset minus its span. */
  readonly startMs: number
  readonly endMs: number
  /** `0..1`, or null with no reading (drawn as an unfilled outline). */
  readonly used: number | null
  /** Blocking right now: drawn hatched. */
  readonly spent: boolean
  readonly estimated: boolean
}

export interface Lane {
  readonly account: AccountView
  readonly kind: LaneKind
  /** Who-column words: the plan, or the state in words. */
  readonly state: string
  readonly fiveHour: LaneBar | null
  readonly week: LaneBar | null
  /** Capacity coming back: from the 5h reset on, or from a held account's return (`heldUntil`). */
  readonly fresh: { readonly startMs: number; readonly endMs: number } | null
  /** Null on every out lane, always. */
  readonly next: NextEvent | null
  readonly routable: boolean
}

export interface LaneGroup {
  readonly provider: string
  readonly name: string
  readonly lanes: readonly Lane[]
  readonly routable: number
}

const FIVE_HOURS_MS = 5 * 3_600_000
const SEVEN_DAYS_MS = 7 * 24 * 3_600_000
const WEEK_KINDS: readonly QuotaWindowKind[] = ["seven_day", "seven_day_opus", "seven_day_sonnet"]

export const EXHAUSTED_STATE = "Needs top-up · no reset is coming"
export const REAUTH_STATE = "Login expired · windows unknown until reconnected"

/** Subscription groups first, then the metered ones; larger groups first inside each. */
export function timelineGroups(
  accounts: readonly AccountView[],
  nowMs: number,
): readonly LaneGroup[] {
  const byProvider = new Map<string, Lane[]>()
  for (const account of accounts) {
    const lanes = byProvider.get(account.provider) ?? []
    lanes.push(timelineLane(account, nowMs))
    byProvider.set(account.provider, lanes)
  }
  const groups = [...byProvider].map(([provider, lanes]) => ({
    provider,
    name: providerDisplayName(provider),
    lanes,
    routable: lanes.filter((lane) => lane.routable).length,
  }))
  const subscribed = (group: LaneGroup) => group.lanes.some((lane) => isSubscription(lane.account))
  return groups.sort(
    (a, b) =>
      Number(subscribed(b)) - Number(subscribed(a)) ||
      b.lanes.length - a.lanes.length ||
      a.name.localeCompare(b.name),
  )
}

export function timelineLane(account: AccountView, nowMs: number): Lane {
  const windows = account.availability?.quotaWindows ?? []
  const base = {
    account,
    routable: isRoutableNow(account.status, windows),
    fiveHour: null,
    week: null,
    fresh: null,
    next: null,
  }
  if (account.status === "exhausted") return { ...base, kind: "exhausted", state: EXHAUSTED_STATE }
  if (account.status === "needs_reauth") return { ...base, kind: "reauth", state: REAUTH_STATE }
  if (account.status === "disabled") return { ...base, kind: "disabled", state: "Disabled" }
  const next = accountEvent(account, nowMs)
  if (!isSubscription(account) && windows.length === 0) {
    const state = account.status === "cooling_down" ? "Cooling down" : "Metered"
    return { ...base, kind: "metered", state: `${state} · no windows`, next }
  }

  const live = liveWindows(windows, nowMs)
  const fiveHour = bar(
    live.find((window) => window.window === "five_hour"),
    FIVE_HOURS_MS,
  )
  const bindingWeekWindow = bindingWeek(live)
  const week = bar(bindingWeekWindow, SEVEN_DAYS_MS)
  // A held account gets nothing back before its last hold lifts, so the fresh segment starts there,
  // and with a hold of unknown length there is no segment at all. An account only a person can
  // bring back gets no forecast of any kind.
  const freshFrom = needsPerson(account, nowMs)
    ? null
    : isHeld(account, nowMs)
      ? (heldUntil(account, nowMs)?.atMs ?? null)
      : (fiveHour?.endMs ?? null)
  return {
    ...base,
    kind: "windows",
    state: laneState(account, live, bindingWeekWindow, nowMs),
    fiveHour,
    week,
    fresh: freshFrom === null ? null : { startMs: freshFrom, endMs: freshFrom + FIVE_HOURS_MS },
    next,
  }
}

function laneState(
  account: AccountView,
  live: readonly QuotaWindowView[],
  week: QuotaWindowView | undefined,
  nowMs: number,
): string {
  if (needsPerson(account, nowMs)) {
    return isCredentialRejected(account) ? "Key refused · rotate it" : "Login gone · reconnect"
  }
  if (account.status === "cooling_down") return "Cooling down"
  // Name the window that blocks; a spent window with no known reset has no bar, so say so here.
  const spent = week?.spent === true ? week : live.find((window) => window.spent)
  if (spent !== undefined) {
    const known = spent.resetSource !== "unknown" && parseInstant(spent.resetsAt) !== null
    return `${quotaWindowLabel(spent.window)} spent${known ? "" : " · reset unknown"}`
  }
  return (
    subscriptionBadge(credentialOf(account)) ?? (isSubscription(account) ? "Active" : "Metered")
  )
}

/**
 * The week window that binds, among live readings only: a spent one first (it is what blocks the
 * lane, and its reset is when the lane frees), then `seven_day`, else the most used per-model one.
 * Among spent ones the latest reset binds, and a spent one with no known reset binds over any:
 * no return is forecast for it, so naming a known one would promise the lane back too early.
 */
function bindingWeek(windows: readonly QuotaWindowView[]): QuotaWindowView | undefined {
  const week = windows.filter((window) => WEEK_KINDS.includes(window.window))
  const spent = week
    .filter((window) => window.spent)
    .sort((a, b) => resetOrForever(b) - resetOrForever(a))[0]
  if (spent !== undefined) return spent
  const all = week.find((window) => window.window === "seven_day")
  if (all !== undefined) return all
  return [...week].sort((a, b) => (windowUsed(b) ?? -1) - (windowUsed(a) ?? -1))[0]
}

function resetOrForever(window: QuotaWindowView): number {
  if (window.resetSource === "unknown") return Number.POSITIVE_INFINITY
  return parseInstant(window.resetsAt) ?? Number.POSITIVE_INFINITY
}

/** A bar only where the window's reset is known: without it there is no span to draw. */
function bar(window: QuotaWindowView | undefined, spanMs: number): LaneBar | null {
  if (window === undefined || window.resetSource === "unknown") return null
  const endMs = parseInstant(window.resetsAt)
  if (endMs === null) return null
  return {
    window: window.window,
    label: quotaWindowLabel(window.window),
    startMs: endMs - spanMs,
    endMs,
    used: windowUsed(window),
    spent: window.spent,
    estimated: window.resetSource === "estimated",
  }
}

/**
 * The lane's text alternative: who, state, and the next event, in one sentence. `formatAt` is the
 * caller's local-time spelling, injected so this stays pure.
 */
export function laneSummary(lane: Lane, nowMs: number, formatAt: (ms: number) => string): string {
  const who = `${lane.account.label}: ${lane.state}`
  if (lane.kind === "exhausted" || lane.kind === "reauth" || lane.kind === "disabled") return who
  const parts = [who]
  for (const shown of [lane.fiveHour, lane.week]) {
    if (shown === null) continue
    const used = shown.used === null ? "no reading" : `${Math.round(shown.used * 100)}% used`
    const label = `${shown.label} window`
    const when = shown.endMs > nowMs ? `resets ${formatAt(shown.endMs)}` : "reset due"
    parts.push(`${label} ${used}${shown.spent ? ", spent" : ""}, ${when}${est(shown.estimated)}`)
  }
  const next = lane.next
  parts.push(
    next === null
      ? "no event ahead"
      : `next: ${next.back ? "back" : "reset"} ${formatAt(next.atMs)}${est(next.estimated)}`,
  )
  return parts.join("; ")
}

function est(estimated: boolean): string {
  return estimated ? " (est.)" : ""
}
