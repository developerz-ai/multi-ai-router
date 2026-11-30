import type { AccountStatus, QuotaWindowKind } from "@multi-ai-router/core"
import type { QuotaWindowView } from "./api/types"
import { parseInstant } from "./quota-windows"
import { axisBounds, axisContains, axisPosition, HOUR_MS } from "./time-axis"
import { isLiveWindow } from "./window-liveness"

// One quota window as a bar on the shared zoom axis (`time-axis.ts`), so the same reset lands at
// the same x on every account card. Pure: a window, its account's status and a clock in,
// positions out.

const onAxis = (atMs: number, nowMs: number) => axisPosition(atMs, nowMs, "zoom")

/** A window's length, where the kind has a fixed one. Spend caps and overage do not. */
const SPAN_MS: Readonly<Record<QuotaWindowKind, number | null>> = {
  five_hour: 5 * HOUR_MS,
  seven_day: 7 * 24 * HOUR_MS,
  seven_day_opus: 7 * 24 * HOUR_MS,
  seven_day_sonnet: 7 * 24 * HOUR_MS,
  spend_limit: null,
  overage: null,
}

export interface WindowLane {
  /** Where the bar starts: when the window opened, or the axis edge when that is unknown. */
  readonly start: number
  /** Where the bar ends: the reset; now when no reset is known; the card edge when exhausted. */
  readonly end: number
  /** Where the used part ends — `start` when there is no reading. */
  readonly fill: number
  /** Whether a reset tick is drawn at `end`: only for an instant inside the axis, never exhausted. */
  readonly tick: boolean
  /** End of the faint "fresh" segment after the reset, or null where none is drawn. */
  readonly freshEnd: number | null
  /** The reset instant the label may print, or null where printing one would be a promise. */
  readonly resetsAtMs: number | null
  /** The reset is the router's guess — the label prefixes "~". */
  readonly estimated: boolean
  readonly spent: boolean
  /** No utilization reading: the bar is empty because nothing was reported, not because 0%. */
  readonly unread: boolean
  /**
   * The reading is from before its known reset (`liveWindows` drops it from the hero): the span it
   * measured has refilled, so it is history awaiting a refresh, not current use. Never on an
   * exhausted account, where no refresh is coming.
   */
  readonly stale: boolean
}

export function windowLane(
  window: QuotaWindowView,
  status: AccountStatus,
  nowMs: number,
): WindowLane {
  const span = SPAN_MS[window.window]
  const reported = parseInstant(window.resetsAt)
  // Checked first: a stored `resetsAt` from before the credits ran out is not a reset to draw.
  const resetsAtMs = status === "exhausted" || window.resetSource === "unknown" ? null : reported
  const openedAtMs = resetsAtMs !== null && span !== null ? resetsAtMs - span : null

  const start = openedAtMs === null ? 0 : onAxis(openedAtMs, nowMs)
  const end =
    status === "exhausted"
      ? 1
      : resetsAtMs === null
        ? onAxis(nowMs, nowMs)
        : onAxis(resetsAtMs, nowMs)
  const used = Math.min(1, Math.max(0, window.utilization ?? 0))
  // Positions clamp, so a reset off the axis would otherwise be ticked at the card's edge.
  const tick = resetsAtMs !== null && axisContains(axisBounds(nowMs, "zoom"), resetsAtMs)
  // A spent window past its reset still blocks routing until a fresh snapshot clears it: the tick
  // stays as history, but nothing may draw capacity as already back.
  const overdue = window.spent && resetsAtMs !== null && resetsAtMs <= nowMs

  return {
    start,
    end,
    fill: start + (end - start) * used,
    tick,
    freshEnd:
      tick && !overdue && resetsAtMs !== null && span !== null
        ? onAxis(resetsAtMs + span, nowMs)
        : null,
    resetsAtMs,
    estimated: resetsAtMs !== null && window.resetSource === "estimated",
    spent: window.spent,
    unread: window.utilization === null,
    stale: status !== "exhausted" && !isLiveWindow(window, nowMs),
  }
}
