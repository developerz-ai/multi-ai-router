import { For, Show } from "solid-js"
import type { FamilyRunway, FleetRunway, UpcomingReset } from "../../lib/overview-runway"
import { formatDuration } from "../../lib/reset-countdown"
import styles from "./RunwayHeadline.module.scss"
import { clockTime, dayName } from "./when"

export interface RunwayHeadlineProps {
  readonly runway: FleetRunway
  readonly nowMs: number
}

/**
 * The first thing on Overview: how much subscription capacity the fleet has left, and when the next
 * window gives some back. The largest family is the headline; each other family gets a line.
 */
export function RunwayHeadline(props: RunwayHeadlineProps) {
  const lead = () => props.runway.families[0]
  const rest = () => props.runway.families.slice(1)
  const meteredNote = () =>
    props.runway.metered > 0 ? "metered accounts have no windows" : undefined

  return (
    <section aria-labelledby="runway-title" class={styles.root}>
      <h2 class={styles.eyebrow} id="runway-title">
        Fleet runway · {dayName(props.nowMs)} {clockTime(props.nowMs)}
      </h2>
      <Show
        fallback={<p class={styles.headline}>No subscription accounts in service</p>}
        when={lead()}
      >
        {(family) => (
          <p class={styles.headline}>
            {leftPhrase(family(), true)} · {resetPhrase(family().nextReset, props.nowMs)}
          </p>
        )}
      </Show>
      <Show when={rest().length > 0 || meteredNote() !== undefined}>
        <p class={styles.others}>
          {[
            ...rest().map(
              (family) =>
                `${leftPhrase(family, false)}, ${resetPhrase(family.nextReset, props.nowMs)}`,
            ),
            ...(meteredNote() === undefined ? [] : [meteredNote()]),
          ].join(" · ")}
        </p>
      </Show>
      <For each={props.runway.families.filter((family) => family.unread > 0)}>
        {(family) => (
          <p class={styles.note}>
            {family.name}: {family.unread} of {family.accounts} not read yet, left out of the share
          </p>
        )}
      </For>
    </section>
  )
}

function leftPhrase(family: FamilyRunway, lead: boolean): string {
  if (family.left === null) return `${family.name} capacity unknown`
  const percent = Math.round(family.left * 100)
  return lead ? `${percent}% of ${family.name} capacity left` : `${family.name} ${percent}% left`
}

function resetPhrase(reset: UpcomingReset | null, nowMs: number): string {
  if (reset === null) return "no reset known"
  return `next reset in ${formatDuration(reset.atMs - nowMs)}${reset.estimated ? " est." : ""}`
}
