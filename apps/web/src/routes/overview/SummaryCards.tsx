import { For, Show } from "solid-js"
import { Skeleton } from "../../components/Skeleton"
import { formatCost } from "../../lib/format"
import { loadedData } from "../../lib/loaded"
import type { NextEvent, TightestPoint } from "../../lib/overview-events"
import type { useUsageSummary } from "../../lib/queries/usage"
import { keyedList } from "./keyed"
import styles from "./SummaryCards.module.scss"
import { clockTime, dayTime } from "./when"

export interface SummaryCardsProps {
  readonly events: readonly NextEvent[]
  readonly tightest: TightestPoint | null
  /** Fixed to seven days: Overview has no window picker. */
  readonly usage: ReturnType<typeof useUsageSummary>
  readonly nowMs: number
}

/** The three cards under the timeline: the next 12 hours, the tightest point, and spend. */
export function SummaryCards(props: SummaryCardsProps) {
  const totals = () => loadedData(props.usage)?.totals
  // Keyed by account: the events are rebuilt every clock tick, and an unchanged row should stay put.
  const events = keyedList(
    () => props.events,
    (event) => event.accountId,
  )

  return (
    <div class={styles.grid}>
      <section aria-labelledby="next-hours" class={styles.card}>
        <h3 class={styles.label} id="next-hours">
          Next 12 hours
        </h3>
        <p class={styles.value}>
          {props.events.length} reset{props.events.length === 1 ? "" : "s"}
        </p>
        <Show
          fallback={<p class={styles.note}>Nothing comes back before then</p>}
          when={props.events.length > 0}
        >
          <ul class={styles.events}>
            <For each={events.ids()}>
              {(id) => {
                const event = events.latest(id)
                return (
                  <li>
                    {event().label}
                    {event().back ? " back" : ""} {clockTime(event().atMs)}
                    {event().estimated ? " est." : ""}
                  </li>
                )
              }}
            </For>
          </ul>
        </Show>
      </section>

      <section aria-labelledby="tightest" class={styles.card}>
        <h3 class={styles.label} id="tightest">
          Tightest point this week
        </h3>
        <Show
          fallback={<p class={styles.note}>No week window has a reading and a known reset</p>}
          when={props.tightest}
        >
          {(point) => (
            <>
              <p class={styles.value}>
                {dayTime(point().resetsAtMs, props.nowMs)}
                {point().estimated ? " est." : ""}
              </p>
              <p class={styles.note}>
                {point().label}'s {point().windowLabel} window is {Math.round(point().used * 100)}%
                used until then
              </p>
            </>
          )}
        </Show>
      </section>

      <section aria-labelledby="spend" class={styles.card}>
        <h3 class={styles.label} id="spend">
          Spend · 7 days · never summed
        </h3>
        <Show
          fallback={
            <Show fallback={<Skeleton height="1.75rem" width="8rem" />} when={props.usage.isError}>
              <p class={styles.note}>could not load</p>
            </Show>
          }
          when={totals()}
        >
          {(spend) => (
            <>
              <p class={styles.spend}>
                <span>
                  <span class={styles.value}>{formatCost(spend().costMetered)}</span>
                  <span class={styles.note}> metered</span>
                </span>
                <span>
                  <span class={styles.value}>{formatCost(spend().costNotional)}</span>
                  <span class={styles.note}> notional</span>
                </span>
              </p>
              <Show when={props.usage.isError}>
                <p class={styles.note}>last reading · the latest refresh failed</p>
              </Show>
            </>
          )}
        </Show>
      </section>
    </div>
  )
}
