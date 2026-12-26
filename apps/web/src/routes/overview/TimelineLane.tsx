import { Show } from "solid-js"
import { StatusDot } from "../../components/StatusDot"
import { type Lane, type LaneBar, laneSummary } from "../../lib/capacity-timeline"
import { cx } from "../../lib/cx"
import { attentionHref } from "../../lib/overview-attention"
import { formatDuration } from "../../lib/reset-countdown"
import type { JSX } from "../../lib/solid-compat"
import {
  type AxisMode,
  axisBounds,
  axisContains,
  axisPosition,
  focusStrip,
} from "../../lib/time-axis"
import { TOP_UP_DETAIL, TOP_UP_LABEL } from "../../lib/top-up"
import styles from "./CapacityTimeline.module.scss"
import { dayName, dayTime } from "./when"

/**
 * A reset label sits on whichever side of its tick has more track. Its box spans from the track's
 * edge to 4px short of the tick, and grows back over the tick only when the label is wider than
 * that room (`min-width: max-content`), so it is never clipped by either edge, at any track width.
 */
function tickLabelStyle(position: number): {
  readonly after: boolean
  readonly style: JSX.CSSProperties
} {
  const after = position < 0.5
  return { after, style: { width: `calc(${pct(after ? 1 - position : position)} - 4px)` } }
}

export interface TimelineLaneProps {
  readonly lane: Lane
  readonly mode: AxisMode
  readonly nowMs: number
  /**
   * Runs an out lane's Top up or Reconnect in place. Without it the action is a link to the
   * account on the Accounts page (Overview); with it, a button (the Accounts page itself).
   */
  readonly onAction?: (lane: Lane) => void
  /** Rendered at the end of the lane, under the track: the Accounts page's expandable card. */
  readonly children?: JSX.Element
}

/**
 * One account's lane: who, the track, and the next event. The track is drawn for sight only
 * (`aria-hidden`); the lane's sentence carries the same facts for a screen reader, and every
 * state is told in words, hatch or dashes as well as colour.
 */
export function TimelineLane(props: TimelineLaneProps) {
  const at = (ms: number) => axisPosition(ms, props.nowMs, props.mode)
  const span = (startMs: number, endMs: number): JSX.CSSProperties => ({
    left: pct(at(startMs)),
    width: pct(Math.max(0, at(endMs) - at(startMs))),
  })
  const strip = () => focusStrip(props.nowMs, props.mode)
  const kind = () => props.lane.kind
  const thin = () => kind() === "metered" || kind() === "disabled"
  const future = () => span(props.nowMs, Number.MAX_SAFE_INTEGER)

  return (
    <li class={styles.lane} data-geometry="account-lane">
      <span class={styles.srOnly}>
        {laneSummary(props.lane, props.nowMs, (ms) => dayTime(ms, props.nowMs))}
      </span>
      <div aria-hidden="true" class={styles.who}>
        <StatusDot compact status={props.lane.account.status} />
        <span class={styles.name}>{props.lane.account.label}</span>
        <span class={styles.state}>{props.lane.state}</span>
      </div>

      <div aria-hidden="true" class={cx(styles.track, thin() && styles.thin)}>
        <Show when={strip()}>
          {(focus) => (
            <span
              class={styles.focus}
              style={{ left: pct(focus().from), width: pct(focus().to - focus().from) }}
            />
          )}
        </Show>
        <Show when={kind() === "exhausted"}>
          <span class={styles.outExhausted} style={future()} />
        </Show>
        <Show when={kind() === "reauth"}>
          <span class={styles.outReauth} style={future()} />
        </Show>
        <Show when={thin()}>
          <span class={styles.thinText}>{kind() === "metered" ? "no windows" : "not routed"}</span>
        </Show>
        <Show when={props.lane.fresh}>
          {(fresh) => <span class={styles.fresh} style={span(fresh().startMs, fresh().endMs)} />}
        </Show>
        <Show when={props.lane.fiveHour}>
          {(bar) => (
            <>
              <WindowBar bar={bar()} row="top" style={span(bar().startMs, bar().endMs)} />
              <BarLabel bar={bar()} position={at(bar().endMs)} />
            </>
          )}
        </Show>
        <Show when={props.lane.week}>
          {(bar) => (
            <>
              <WindowBar bar={bar()} row="bottom" style={span(bar().startMs, bar().endMs)} />
              <Show
                when={
                  bar().endMs > props.nowMs &&
                  axisContains(axisBounds(props.nowMs, props.mode), bar().endMs)
                }
              >
                <span class={styles.tick} style={{ left: pct(at(bar().endMs)) }} />
                <TickLabel bar={bar()} position={at(bar().endMs)} />
              </Show>
            </>
          )}
        </Show>
        <span class={styles.now} style={{ left: pct(at(props.nowMs)) }} />
      </div>

      <div
        aria-hidden={kind() === "exhausted" || kind() === "reauth" ? undefined : "true"}
        class={styles.next}
      >
        <NextCell {...props} />
      </div>
      <Show when={props.children !== undefined}>
        <div class={styles.extra}>{props.children}</div>
      </Show>
    </li>
  )
}

function NextCell(props: TimelineLaneProps) {
  const kind = () => props.lane.kind
  return (
    <Show
      fallback={
        <Show fallback={<span class={styles.nextNone}>no reset known</span>} when={props.lane.next}>
          {(next) => (
            <>
              <span class={styles.countdown}>
                {next().back ? "back in " : ""}
                {formatDuration(next().atMs - props.nowMs)}
              </span>
              <span class={styles.nextAt}>
                {dayTime(next().atMs, props.nowMs)}
                {next().estimated ? " est." : ""}
              </span>
            </>
          )}
        </Show>
      }
      when={kind() === "exhausted" || kind() === "reauth"}
    >
      <Show
        fallback={
          <a
            class={styles.action}
            href={attentionHref(
              kind() === "exhausted" ? "exhausted" : "reauth",
              props.lane.account.id,
            )}
          >
            <ActionWords lane={props.lane} />
          </a>
        }
        when={props.onAction}
      >
        {(run) => (
          <button class={styles.action} onClick={() => run()(props.lane)} type="button">
            <ActionWords lane={props.lane} />
          </button>
        )}
      </Show>
    </Show>
  )
}

/**
 * The 5h bar's use, just past its end ("5h 71%", "5h spent"), as E draws it. Sight only: the lane's
 * sentence already says it. On the track side with more room, like a reset label.
 */
function BarLabel(props: { readonly bar: LaneBar; readonly position: number }) {
  const label = () => tickLabelStyle(props.position)
  const use = () =>
    props.bar.spent
      ? "spent"
      : props.bar.used === null
        ? ""
        : `${Math.round(props.bar.used * 100)}%`
  return (
    <Show when={use() !== ""}>
      <span
        class={cx(styles.barLabel, label().after && styles.barLabelAfter)}
        data-bar-label
        style={label().style}
      >
        {props.bar.label} {use()}
      </span>
    </Show>
  )
}

/** "Top up" or "Reconnect", and for a screen reader the account and what the press runs. */
function ActionWords(props: { readonly lane: Lane }) {
  const exhausted = () => props.lane.kind === "exhausted"
  return (
    <>
      {exhausted() ? TOP_UP_LABEL : "Reconnect"}
      <span class={styles.srOnly}>
        {" "}
        {props.lane.account.label}
        {exhausted() ? `: ${TOP_UP_DETAIL}` : ""}
      </span>
    </>
  )
}

function TickLabel(props: { readonly bar: LaneBar; readonly position: number }) {
  const label = () => tickLabelStyle(props.position)
  return (
    <span
      class={cx(styles.tickLabel, label().after && styles.tickLabelAfter)}
      style={label().style}
    >
      <span class={props.bar.spent ? styles.onSpent : undefined}>
        {props.bar.label} · {dayName(props.bar.endMs)}
        {props.bar.estimated ? " est." : ""}
      </span>
    </span>
  )
}

function WindowBar(props: {
  readonly bar: LaneBar
  readonly row: "top" | "bottom"
  readonly style: JSX.CSSProperties
}) {
  return (
    <span
      class={cx(
        styles.bar,
        props.row === "top" ? styles.top : styles.bottom,
        props.bar.estimated && styles.estimated,
      )}
      style={props.style}
    >
      <span
        class={cx(styles.used, props.bar.spent && styles.spent)}
        style={{ width: pct(props.bar.spent ? 1 : (props.bar.used ?? 0)) }}
      />
    </span>
  )
}

function pct(fraction: number): string {
  return `${(fraction * 100).toFixed(3)}%`
}
