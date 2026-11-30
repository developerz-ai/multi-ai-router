import { A } from "@solidjs/router"
import { type JSX, Show } from "solid-js"
import { StatusDot } from "../../components/StatusDot"
import { type Lane, type LaneBar, laneSummary } from "../../lib/capacity-timeline"
import { cx } from "../../lib/cx"
import { attentionHref } from "../../lib/overview-attention"
import { formatDuration } from "../../lib/reset-countdown"
import {
  type AxisMode,
  axisBounds,
  axisContains,
  axisPosition,
  focusStrip,
} from "../../lib/time-axis"
import styles from "./CapacityTimeline.module.scss"
import { dayName, dayTime } from "./when"

/**
 * A reset label normally ends just before its tick; this close to the track's start it would be
 * clipped, so it starts just after the tick instead.
 */
const LABEL_FLIP_BEFORE = 0.2

export interface TimelineLaneProps {
  readonly lane: Lane
  readonly mode: AxisMode
  readonly nowMs: number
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
    <li class={cx(styles.lane, thin() && styles.thinLane)}>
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
          {(bar) => <WindowBar bar={bar()} row="top" style={span(bar().startMs, bar().endMs)} />}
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
                <span class={styles.tick} style={{ left: pct(at(bar().endMs)) }}>
                  <span
                    class={cx(
                      styles.tickLabel,
                      at(bar().endMs) < LABEL_FLIP_BEFORE && styles.tickLabelAfter,
                    )}
                  >
                    {bar().label} · {dayName(bar().endMs)}
                    {bar().estimated ? " est." : ""}
                  </span>
                </span>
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
      <A
        class={styles.action}
        href={attentionHref(kind() === "exhausted" ? "exhausted" : "reauth", props.lane.account.id)}
      >
        {kind() === "exhausted" ? "Re-check" : "Reconnect"}
        <span class={styles.srOnly}> {props.lane.account.label}</span>
      </A>
    </Show>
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
