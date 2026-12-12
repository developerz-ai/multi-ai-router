import { For, untrack } from "solid-js"
import type { Lane, LaneGroup } from "../../lib/capacity-timeline"
import type { Accessor, JSX } from "../../lib/solid-compat"
import { type AxisMode, axisPosition, axisTicks } from "../../lib/time-axis"
import styles from "./CapacityTimeline.module.scss"
import { keyedList } from "./keyed"
import { TimelineLane } from "./TimelineLane"
import { TimelineLegend } from "./TimelineLegend"
import { clockTime, dayName } from "./when"

/**
 * How far (as a share of the track) a tick label must sit from "now" to be printed. A phone's track
 * is ~310px and its labels are clock times; the wider axis prints three-letter days.
 */
const NOW_LABEL_CLEARANCE: Readonly<Record<AxisMode, number>> = { day: 0.2, zoom: 0.11, even: 0.11 }

export interface CapacityTimelineProps {
  readonly groups: readonly LaneGroup[]
  /** `day` on a phone: every lane on a shared next-24-hours axis. */
  readonly mode: AxisMode
  readonly nowMs: number
  /** Out lanes run their action in place instead of linking (see `TimelineLane`). */
  readonly onAction?: (lane: Lane) => void
  /**
   * Extra content under a lane: the Accounts page's expandable card. Handed the lane as an accessor
   * and built once per account, so a clock tick or a poll updates it in place, never rebuilds it.
   */
  readonly laneExtra?: (lane: Accessor<Lane>) => JSX.Element
  /**
   * A control after the groups (the phone list's metered Show/Hide), and the groups it reveals,
   * drawn after it: in reading and Tab order the revealed lanes follow the press that showed them.
   */
  readonly disclosure?: JSX.Element
  readonly disclosed?: readonly LaneGroup[]
}

/**
 * "When does capacity come back?", one lane per account. Inline HTML positioned by the pure axis,
 * no chart library. Groups and lanes are keyed by provider and account id: they are rebuilt on every
 * clock tick, and a lane's DOM (and a focused Re-check or Reconnect link) must stay with its account.
 *
 * The now line is static: everything is placed relative to now, so the bars move with the clock
 * and nothing on the page animates, reduced motion or not.
 */
export function CapacityTimeline(props: CapacityTimelineProps) {
  const groups = keyedList(
    () => props.groups,
    (group) => group.provider,
  )
  const disclosed = keyedList(
    () => props.disclosed ?? [],
    (group) => group.provider,
  )
  const section = (list: typeof groups) => (
    <For each={list.ids()}>
      {(provider) => (
        <GroupSection
          group={list.latest(provider)}
          laneExtra={props.laneExtra}
          mode={props.mode}
          nowMs={props.nowMs}
          onAction={props.onAction}
        />
      )}
    </For>
  )
  // A tick label right beside "now" would print over it, so those are dropped.
  const nowAt = () => axisPosition(props.nowMs, props.nowMs, props.mode)
  const ticks = () =>
    axisTicks(props.nowMs, props.mode).filter(
      (tick) => Math.abs(tick.position - nowAt()) >= NOW_LABEL_CLEARANCE[props.mode],
    )
  const tickLabel = (atMs: number) => (props.mode === "day" ? clockTime(atMs) : dayName(atMs))

  return (
    <section aria-labelledby="timeline-title" class={styles.root}>
      <h2 class={styles.title} id="timeline-title">
        Capacity timeline
      </h2>
      <div aria-hidden="true" class={styles.axis}>
        <span />
        <div class={styles.axisTrack}>
          <span
            class={styles.axisNow}
            style={{ left: `${axisPosition(props.nowMs, props.nowMs, props.mode) * 100}%` }}
          >
            now
          </span>
          <For each={ticks()}>
            {(tick) => (
              <span class={styles.axisTick} style={{ left: `${tick.position * 100}%` }}>
                {tickLabel(tick.atMs)}
              </span>
            )}
          </For>
        </div>
        <span />
      </div>
      {section(groups)}
      {props.disclosure}
      {section(disclosed)}
      <TimelineLegend zoomed={props.mode === "zoom"} />
    </section>
  )
}

function GroupSection(props: {
  readonly group: Accessor<LaneGroup>
  readonly mode: AxisMode
  readonly nowMs: number
  readonly onAction?: (lane: Lane) => void
  readonly laneExtra?: (lane: Accessor<Lane>) => JSX.Element
}) {
  const lanes = keyedList(
    () => props.group().lanes,
    (lane) => lane.account.id,
  )
  return (
    <section aria-labelledby={`lanes-${props.group().provider}`} class={styles.group}>
      <h3 class={styles.groupTitle} id={`lanes-${props.group().provider}`}>
        {props.group().name} · {props.group().routable} of {props.group().lanes.length} routable
      </h3>
      <ul class={styles.lanes}>
        <For each={lanes.ids()}>
          {(id) => {
            const lane = lanes.latest(id)
            const extra = untrack(() => props.laneExtra?.(lane))
            return (
              <TimelineLane
                lane={lane()}
                mode={props.mode}
                nowMs={props.nowMs}
                onAction={props.onAction}
              >
                {extra}
              </TimelineLane>
            )
          }}
        </For>
      </ul>
    </section>
  )
}
