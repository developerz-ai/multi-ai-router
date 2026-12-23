import { Show } from "solid-js"
import { Sparkline } from "../../components/Sparkline"
import { formatCost, formatCount } from "../../lib/format"
import { TABLE_USAGE_WINDOW } from "../../lib/queries/table-usage"
import type { UsageRowSummary } from "../../lib/usage-index"
import styles from "./TrafficCell.module.scss"

export interface TrafficCellProps {
  readonly usage: UsageRowSummary
  /** Names the trend for assistive tech — "Requests per day for account claude-max-1". */
  readonly label: string
  /** True while the usage query is still in flight. Renders a dash, never a zero. */
  readonly loading?: boolean
  /**
   * False for a metered-only API account with no notional spend: a `$0.00 notional` beside every
   * API key is a figure about a billing basis the account does not have. Defaults to true.
   */
  readonly showNotional?: boolean
  /**
   * A list row: the figures alone, no sparkline — the trend is in the detail pane. The count and
   * spend lines are the same elements, so a row states the cost exactly as its card does.
   */
  readonly compact?: boolean
}

/**
 * One row's traffic and spend in a single compact column — the accounts table's answer to
 * "is this account carrying anything", where eleven columns already compete for the width.
 *
 * Three states, each honest: **pending** is a dash (zero is a measurement, not a placeholder);
 * **no traffic** is the words, not a sparkline of nothing beside two `$0.00`s; and a served row
 * shows the trend, the count, and the two spend figures with their meaning on hover — *metered*
 * is real money, *notional* is attributed spend on a subscription, and they are never summed.
 */
export function TrafficCell(props: TrafficCellProps) {
  const silent = () =>
    props.usage.requests === 0 && props.usage.costMetered === 0 && props.usage.costNotional === 0

  return (
    <Show fallback={<span class={styles.muted}>—</span>} when={props.loading !== true}>
      <Show fallback={<span class={styles.muted}>no traffic</span>} when={!silent()}>
        <div class={styles.root} data-compact={props.compact === true ? "true" : undefined}>
          <Show when={props.compact !== true}>
            <Sparkline label={props.label} points={props.usage.series} />
          </Show>
          <div class={styles.figures}>
            <span class={styles.requests}>
              {formatCount(props.usage.requests)}
              <span class={styles.unit}> req / {TABLE_USAGE_WINDOW}</span>
            </span>
            <span class={styles.spend}>
              {/* Solid swatch for real money, hatched for attributed: the two never read as one. */}
              <span title="Metered — real money, from a priced model.">
                <span aria-hidden="true" class={styles.metered} />
                {formatCost(props.usage.costMetered)}
              </span>
              <Show when={props.showNotional !== false}>
                <span
                  class={styles.notional}
                  title="Notional — attributed spend on a subscription account. Not billed, never added to metered."
                >
                  <span aria-hidden="true" class={styles.hatch} />
                  {formatCost(props.usage.costNotional)} notional
                </span>
              </Show>
            </span>
          </div>
        </div>
      </Show>
    </Show>
  )
}
