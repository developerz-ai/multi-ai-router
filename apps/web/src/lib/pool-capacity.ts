import type { AccountStatus, QuotaWindowKind, ResetSource } from "@multi-ai-router/core"
import type { QuotaWindowView } from "./api/types"
import { measuredFraction } from "./quota-measured"
import {
  formatUtilization,
  parseInstant,
  QUOTA_WINDOW_DISPLAY_ORDER,
  quotaWindowLabel,
} from "./quota-windows"
import { describeInstant, describeReset } from "./reset-countdown"

// What a pool member chip draws: how much is left in the window that will run out first, and one
// line saying so. Pure: windows, status and a clock in; the instant formatter is injected so the
// line is testable without a locale.

/** Below this share left, the fill's edge turns amber. Exactly 15% left is not yet low. */
export const CAPACITY_LOW = 0.15

export interface BindingCapacity {
  readonly window: QuotaWindowKind
  /** `0..1` — what the binding window has left. */
  readonly left: number
  readonly low: boolean
  readonly resetsAt: string | null
  readonly resetSource: ResetSource
}

/**
 * The binding window: a spent one if any (it is what blocks the account, whatever its stale
 * reading says), else the fullest. `overage` never binds — it is the paid allowance beyond the
 * included windows and never blocks an account by itself. A reading whose reset has passed
 * describes a window that has since refilled, so it never binds. Null where no live window has a
 * reading: an unread account is not a full bar.
 */
export function bindingCapacity(
  windows: readonly QuotaWindowView[],
  nowMs: number,
): BindingCapacity | null {
  let binding: { readonly window: QuotaWindowView; readonly used: number } | null = null
  for (const kind of QUOTA_WINDOW_DISPLAY_ORDER) {
    if (kind === "overage") continue
    const window = windows.find((candidate) => candidate.window === kind)
    if (window === undefined) continue
    const resetsAtMs = parseInstant(window.resetsAt)
    if (resetsAtMs !== null && resetsAtMs <= nowMs) continue
    const used = window.spent ? 1 : (window.utilization ?? measuredFraction(window))
    if (used === null) continue
    if (binding === null || used > binding.used) binding = { window, used }
  }
  if (binding === null) return null
  const left = Math.min(1, Math.max(0, 1 - binding.used))
  return {
    window: binding.window.window,
    left,
    low: left < CAPACITY_LOW,
    resetsAt: binding.window.resetsAt,
    resetSource: binding.window.resetSource,
  }
}

export type ChipState = "active" | "cooling" | "exhausted" | "reauth" | "disabled"

export interface ChipAccountState {
  readonly status: AccountStatus
  /** The account-level reset, for a cooling account's "back in". */
  readonly resetsAt: string | null
  readonly resetSource: ResetSource
}

export interface ChipSummary {
  readonly state: ChipState
  /** `0..1`, or null where nothing was read. */
  readonly fill: number | null
  readonly low: boolean
  readonly line: string
}

const STATE: Readonly<Record<AccountStatus, ChipState>> = {
  active: "active",
  cooling_down: "cooling",
  exhausted: "exhausted",
  needs_reauth: "reauth",
  disabled: "disabled",
}

export function chipSummary(
  account: ChipAccountState,
  windows: readonly QuotaWindowView[],
  nowMs: number,
  formatAt: (epochMs: number) => string,
): ChipSummary {
  const capacity = bindingCapacity(windows, nowMs)
  const state = STATE[account.status]
  const base = { state, fill: capacity?.left ?? null, low: capacity?.low ?? false }
  switch (state) {
    // Checked before any window: a stored reset on an exhausted account is not a promise.
    case "exhausted":
      return { ...base, line: "needs top-up" }
    case "reauth":
      return { ...base, line: "reconnect" }
    case "disabled":
      return { ...base, line: "disabled" }
    case "cooling":
      return { ...base, line: coolingLine(account, nowMs) }
    case "active":
      return { ...base, line: capacityLine(capacity, nowMs, formatAt) }
  }
}

function coolingLine(account: ChipAccountState, nowMs: number): string {
  const reset = describeReset(
    {
      status: account.status,
      resetsAt: parseInstant(account.resetsAt),
      resetSource: account.resetSource,
    },
    nowMs,
  )
  if (reset.countdown !== null) return `back ${reset.countdown}`
  return reset.kind === "due" ? "back any moment" : "back — time unknown"
}

function capacityLine(
  capacity: BindingCapacity | null,
  nowMs: number,
  formatAt: (epochMs: number) => string,
): string {
  if (capacity === null) return "no quota reading"
  const left = `${formatUtilization(capacity.left)} left`
  const label = quotaWindowLabel(capacity.window)
  const resetsAtMs = parseInstant(capacity.resetsAt)
  const reset = describeInstant(resetsAtMs, capacity.resetSource, nowMs)
  if (reset.kind === "unknown" || resetsAtMs === null) return `${left} · ${label} reset unknown`
  if (reset.kind === "due") return `${left} · ${label} reset due`
  // Reported is the quiet default; only a guess is labelled.
  const trust = reset.qualifier === "estimated" ? " (estimated)" : ""
  return `${left} · ${label} resets ${formatAt(resetsAtMs)}${trust}`
}
