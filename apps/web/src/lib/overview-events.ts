import type { QuotaWindowKind } from "@multi-ai-router/core"
import { needsPerson } from "./account-sort"
import type { AccountView } from "./api/types"
import {
  accountResets,
  futureInstant,
  heldUntil,
  inService,
  isHeld,
  isSubscription,
  type UpcomingReset,
  windowUsed,
} from "./overview-runway"
import { quotaWindowLabel } from "./quota-windows"
import { liveWindows } from "./window-liveness"

// Overview's two summary cards under the timeline, pure half: what comes back in the next twelve
// hours, and the seven-day window closest to its limit. Pure: list and `nowMs` in.

export const NEXT_HOURS_MS = 12 * 3_600_000

export interface NextEvent extends UpcomingReset {
  readonly accountId: string
  readonly label: string
  /** A held account becoming routable ("back"), rather than one of its windows refilling. */
  readonly back: boolean
}

/**
 * One event per account inside the next twelve hours, soonest first: a held account's return (the
 * latest of its holds), or else the earliest of its window resets. Accounts only a person can bring
 * back have no event, ever. Metered accounts count like any other: a cooldown ending or a quota
 * window refilling is capacity either way.
 */
export function nextEvents(
  accounts: readonly AccountView[],
  nowMs: number,
  horizonMs = NEXT_HOURS_MS,
): readonly NextEvent[] {
  const events: NextEvent[] = []
  for (const account of accounts.filter(inService)) {
    const event = accountEvent(account, nowMs)
    if (event !== null && event.atMs - nowMs <= horizonMs) events.push(event)
  }
  return events.sort((a, b) => a.atMs - b.atMs)
}

/** The account's next event at any distance, or null when no clock brings anything back. */
export function accountEvent(account: AccountView, nowMs: number): NextEvent | null {
  const who = { accountId: account.id, label: account.label }
  if (needsPerson(account, nowMs)) return null
  if (isHeld(account, nowMs)) {
    const back = heldUntil(account, nowMs)
    return back === null ? null : { ...who, ...back, back: true }
  }
  // Any account with quota windows, metered or not: a window refilling is capacity coming back.
  const first = [...accountResets(account, nowMs)].sort((a, b) => a.atMs - b.atMs)[0]
  return first === undefined ? null : { ...who, ...first, back: false }
}

const WEEK_WINDOWS: ReadonlySet<QuotaWindowKind> = new Set([
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
])

export interface TightestPoint {
  readonly accountId: string
  readonly label: string
  readonly window: QuotaWindowKind
  /** "7d", "7d Opus" — the window's own short name. */
  readonly windowLabel: string
  readonly used: number
  readonly resetsAtMs: number
  readonly estimated: boolean
}

/**
 * The seven-day window closest to its limit across the subscription fleet, and when it frees.
 * Accounts only a person can bring back (`needsPerson`) are not candidates: their windows are not
 * what holds them back. Only live readings count (`liveWindows`).
 * Ties go to the window that frees later, the longer squeeze. Null when no week window has both a
 * reading and a known reset.
 */
export function tightestPoint(
  accounts: readonly AccountView[],
  nowMs: number,
): TightestPoint | null {
  let best: TightestPoint | null = null
  for (const account of accounts.filter(inService).filter(isSubscription)) {
    if (needsPerson(account, nowMs)) continue
    for (const window of liveWindows(account.availability?.quotaWindows ?? [], nowMs)) {
      if (!WEEK_WINDOWS.has(window.window)) continue
      const used = windowUsed(window)
      const reset = futureInstant(window.resetsAt, window.resetSource, nowMs)
      if (used === null || reset === null) continue
      const tighter =
        best === null || used > best.used || (used === best.used && reset.atMs > best.resetsAtMs)
      if (!tighter) continue
      best = {
        accountId: account.id,
        label: account.label,
        window: window.window,
        windowLabel: quotaWindowLabel(window.window),
        used,
        resetsAtMs: reset.atMs,
        estimated: reset.estimated,
      }
    }
  }
  return best
}
