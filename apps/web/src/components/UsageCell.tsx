import { Show } from "solid-js"
import { formatCount } from "../lib/format"
import { TABLE_USAGE_WINDOW } from "../lib/queries/table-usage"
import type { UsageRowSummary } from "../lib/usage-index"
import { Sparkline } from "./Sparkline"
import styles from "./UsageCell.module.scss"

export interface UsageCellProps {
  readonly usage: UsageRowSummary
  /** Names the trend for assistive tech — "Requests per day for key acme-ci". */
  readonly label: string
  /** True while the usage query is still in flight. Renders a dash, never a zero. */
  readonly loading?: boolean
}

/**
 * One key's traffic: the trend, and the request count over the window the figure names.
 * Spend is deliberately not here: `KeyCardUsage` prints it beside this, because crammed
 * together the pair overflowed and painted through its neighbour (issue #62).
 *
 * **A pending query renders "—", not "0".** Zero is a measurement — it says this key served
 * nothing all week — and showing it before the data lands makes a busy key look idle.
 */
export function UsageCell(props: UsageCellProps) {
  return (
    <Show fallback={<span class={styles.pending}>—</span>} when={props.loading !== true}>
      <div class={styles.root}>
        <Sparkline label={props.label} points={props.usage.series} />

        <div class={styles.figures}>
          <span class={styles.requests}>{formatCount(props.usage.requests)}</span>
          <span class={styles.unit}>req / {TABLE_USAGE_WINDOW}</span>
        </div>
      </div>
    </Show>
  )
}
