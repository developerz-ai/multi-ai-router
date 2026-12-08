import type { AccountStatus } from "@multi-ai-router/core"
import { createMemo, For, Show } from "solid-js"
import { Badge } from "../../components/Badge"
import { type WindowLane, windowLane } from "../../lib/account-window-lane"
import type { QuotaWindowView } from "../../lib/api/types"
import { formatAbsolute } from "../../lib/format"
import { describeQuotaWindowStatic, orderedQuotaWindows } from "../../lib/quota-windows"
import { formatDuration } from "../../lib/reset-countdown"
import { Index } from "../../lib/solid-compat"
import { axisPosition, FOCUS_MS, ZOOM_RELATIVE_LABELS } from "../../lib/time-axis"
import styles from "./WindowLanes.module.scss"

export interface WindowLanesProps {
  readonly owner: string
  readonly status: AccountStatus
  readonly windows: readonly QuotaWindowView[]
  readonly nowMs: number
}

const pct = (fraction: number) => `${(fraction * 100).toFixed(3)}%`

/** Now and the end of the zoomed 12 h sit at the same place at any clock: offsets, not instants. */
const NOW_POSITION = axisPosition(0, 0, "zoom")
const FOCUS_END_POSITION = axisPosition(FOCUS_MS, 0, "zoom")

const SOON = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
// Days out, the hour is enough to place it; the full instant is on hover.
const LATER = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric" })
const DAY_MS = 86_400_000
/** An unspent reading past its known reset: the span it measured has refilled since. */
const STALE_TEXT = "reading from before its reset · refreshing"

/**
 * One row per quota window, every bar on the same time axis (`time-axis.ts`, the one Overview
 * draws on too), so the same reset sits at the same x on every card. A bar runs from when its window opened to its
 * reset, filled by use; spent is hatched and says "spent"; a faint fresh segment after the reset
 * shows capacity coming back. An exhausted account draws no reset tick and no reset time.
 */
export function WindowLanes(props: WindowLanesProps) {
  const windows = createMemo(() => orderedQuotaWindows(props.windows))

  return (
    <div class={styles.root}>
      <ul aria-label={`Quota windows for ${props.owner}`} class={styles.rows}>
        <Index each={windows()}>
          {(window) => {
            const display = createMemo(() => describeQuotaWindowStatic(window()))
            // Once per row per tick: every binding below reads the same geometry.
            const lane = createMemo(() => windowLane(window(), props.status, props.nowMs))
            const reset = createMemo(() => describeLaneReset(lane(), props))
            const width = () => Math.max(0, lane().end - lane().start)
            return (
              <li
                class={styles.row}
                data-spent={display().spent ? "true" : "false"}
                data-stale={lane().stale ? "true" : "false"}
              >
                <span class={styles.label} title={display().title}>
                  {display().label}
                </span>
                <span
                  aria-label={
                    lane().stale
                      ? `${display().title}: ${STALE_TEXT}`
                      : `${display().title}: ${display().utilizationText} used, ${reset().text}${
                          display().spent ? ", spent" : ""
                        }`
                  }
                  class={styles.lane}
                  role="img"
                  title={[display().utilizationNote, reset().title]
                    .filter((part) => part !== null)
                    .join(" · ")}
                >
                  <span
                    class={styles.focus}
                    style={{
                      left: pct(NOW_POSITION),
                      width: pct(FOCUS_END_POSITION - NOW_POSITION),
                    }}
                  />
                  <Show when={lane().freshEnd}>
                    {(freshEnd) => (
                      <span
                        class={styles.fresh}
                        style={{ left: pct(lane().end), width: pct(freshEnd() - lane().end) }}
                      />
                    )}
                  </Show>
                  <span
                    class={styles.bar}
                    data-unread={lane().unread ? "true" : undefined}
                    style={{ left: pct(lane().start), width: pct(width()) }}
                  >
                    <span
                      class={styles.fill}
                      style={{
                        width: width() === 0 ? "0%" : pct((lane().fill - lane().start) / width()),
                      }}
                    />
                  </span>
                  <Show when={lane().tick}>
                    <span class={styles.tick} data-reset-tick style={{ left: pct(lane().end) }} />
                  </Show>
                  <span class={styles.now} style={{ left: pct(NOW_POSITION) }} />
                </span>
                <span class={styles.used}>{display().utilizationText}</span>
                {/* Spent sits beside the reset, never in its place: the time and the countdown
                    are what tell the operator how long it holds. */}
                <span class={styles.detail}>
                  <Show
                    fallback={lane().stale ? STALE_TEXT : reset().text}
                    when={!lane().stale && reset().at}
                  >
                    {(at) => (
                      <>
                        resets{" "}
                        <span data-reset-at title={reset().title ?? undefined}>
                          {at()}
                        </span>
                        <Show when={reset().countdown}>
                          {(countdown) => <> · in {countdown()}</>}
                        </Show>
                      </>
                    )}
                  </Show>
                  <Show when={display().spent}>
                    {" "}
                    <Badge
                      title="This window is what is holding the account out of routing."
                      tone="danger"
                    >
                      spent
                    </Badge>
                  </Show>
                </span>
              </li>
            )
          }}
        </Index>
      </ul>
      <div aria-hidden="true" class={styles.axis}>
        <span />
        <span class={styles.ticks}>
          <For each={ZOOM_RELATIVE_LABELS}>
            {(tick) => (
              <span
                class={styles.tickLabel}
                data-align={tick.align}
                style={{ left: pct(tick.position) }}
              >
                {tick.label}
              </span>
            )}
          </For>
        </span>
        <span />
      </div>
    </div>
  )
}

interface LaneReset {
  /** The whole line when there is no instant to print: "no reset", "reset unknown", "reset due". */
  readonly text: string
  /** The compact local time, "~" first when it is the router's estimate. Null without one. */
  readonly at: string | null
  readonly countdown: string | null
  /** The full instant for hover, marked "(estimated)" when it is. */
  readonly title: string | null
}

/**
 * The reset beside the bar: compact time and countdown, "~" on an estimate, reported unmarked.
 * Exhausted gets words only — no clock fixes it.
 */
function describeLaneReset(
  lane: WindowLane,
  context: { readonly status: AccountStatus; readonly nowMs: number },
): LaneReset {
  const none = (text: string): LaneReset => ({ text, at: null, countdown: null, title: null })
  if (context.status === "exhausted") return none("no reset")
  const atMs = lane.resetsAtMs
  if (atMs === null) return none("reset unknown")
  const title = `resets ${formatAbsolute(atMs)}${lane.estimated ? " (estimated)" : ""}`
  if (atMs <= context.nowMs) return { ...none("reset due"), title }
  const format = atMs - context.nowMs < DAY_MS ? SOON : LATER
  const at = `${lane.estimated ? "~" : ""}${format.format(atMs)}`
  const countdown = formatDuration(atMs - context.nowMs)
  return { text: `resets ${at}, in ${countdown}`, at, countdown, title }
}
