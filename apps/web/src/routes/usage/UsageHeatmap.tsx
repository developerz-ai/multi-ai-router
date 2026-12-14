import { createUniqueId } from "solid-js"
import { type JSX } from "../../lib/solid-compat"
import type { HeatGrid as Grid } from "../../lib/usage-heat-grid"
import { HeatGrid } from "./HeatGrid"
import styles from "./UsageHeatmap.module.scss"

export interface UsageHeatmapProps {
  readonly title: string
  /** The window's total, already worded. Spend passes two figures side by side, never one. */
  readonly total: JSX.Element
  /** The one cell worth naming ("Busiest day · Thu Sep 10 · 390"), or what to say instead. */
  readonly note: string
  readonly grid: Grid
  readonly ramp: "heat" | "errors"
  readonly hint: string
  readonly outsideKey?: boolean
  /** A caveat printed before the grid (a floor), so it is read before the cells. */
  readonly caveat?: string
}

/** One heatmap card: a heading, the total, the note, and the grid (`HeatGrid`). */
export function UsageHeatmap(props: UsageHeatmapProps) {
  const headingId = createUniqueId()
  return (
    <section aria-labelledby={headingId} class={styles.card}>
      <header class={styles.head}>
        <h3 class={styles.title} id={headingId}>
          {props.title}
        </h3>
        <p class={styles.total}>{props.total}</p>
        <p class={styles.note}>{props.note}</p>
        {props.caveat === undefined ? null : <p class={styles.caveat}>{props.caveat}</p>}
      </header>
      <HeatGrid
        grid={props.grid}
        hint={props.hint}
        labelledBy={headingId}
        outsideKey={props.outsideKey}
        ramp={props.ramp}
      />
    </section>
  )
}
