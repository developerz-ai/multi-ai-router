import { For } from "solid-js"
import {
  breakdownFor,
  USAGE_DIMENSIONS,
  type UsageDimension,
  type UsageSummary,
  usageDimensionLabel,
} from "../../lib/api/usage"
import { UsageBreakdown } from "./UsageBreakdown"
import { UsageTopN } from "./UsageTopN"
import styles from "./UsageWindowPicker.module.scss"

/** How many rows a leaderboard shows. Enough to name the outliers, few enough to read at a glance. */
const TOP_N = 5

/**
 * Totals per key, owner, tool, account, pool and model: one dimension at a time, as a top-N
 * leaderboard and the full table with an inline sparkline per row. Metered and notional stay two
 * columns and two rankings in both — never one.
 */
export function UsageByDimension(props: {
  readonly data: UsageSummary
  readonly dimension: UsageDimension
  readonly onDimension: (dimension: UsageDimension) => void
}) {
  const rows = () => breakdownFor(props.data, props.dimension)

  return (
    <>
      {/* The same segmented control as the window picker, so they read as the same kind of
          switch. */}
      <fieldset class={styles.windows}>
        <legend class={styles.groupLabel}>Break down by</legend>
        <For each={USAGE_DIMENSIONS}>
          {(value) => (
            <button
              aria-pressed={props.dimension === value ? "true" : "false"}
              class={styles.window}
              onClick={() => props.onDimension(value)}
              type="button"
            >
              {usageDimensionLabel(value)}
            </button>
          )}
        </For>
      </fieldset>

      <UsageTopN dimension={props.dimension} limit={TOP_N} rows={rows()} />
      <UsageBreakdown bucket={props.data.bucket} dimension={props.dimension} rows={rows()} />
    </>
  )
}
