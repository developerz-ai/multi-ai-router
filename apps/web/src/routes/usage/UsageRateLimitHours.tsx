import { createMemo, Show } from "solid-js"
import type { UsageFailureSplit } from "../../lib/api/usage"
import { formatCount } from "../../lib/format"
import { rateLimitGrid, rateLimitPeak, type WindowBounds } from "../../lib/usage-heat-grid"
import { UsageHeatmap } from "./UsageHeatmap"

export interface UsageRateLimitHoursProps {
  readonly failures: UsageFailureSplit
  /** Named in the title so the counts are never read against the wrong range. */
  readonly windowLabel: string
  /** The summary's UTC bounds: hours outside them are drawn as never measured. */
  readonly bounds: WindowBounds
}

/**
 * When rate limits hit: `quota_exhausted` attempts by UTC weekday × hour, summed over the window,
 * on the warm ramp. A recurring dark band is a schedule colliding with a provider's window — the
 * thing a daily calendar averages away.
 *
 * Read from the same retained rows as the failure split, so a `partial` window makes every cell a
 * floor; the card says so before the grid. Drawn only when the summary carries a 7 × 24 grid.
 */
export function UsageRateLimitHours(props: UsageRateLimitHoursProps) {
  const byHour = () => props.failures.quotaExhaustedByHour
  const grid = createMemo(() => {
    const hours = byHour()
    return hours === undefined ? undefined : rateLimitGrid(hours, props.bounds)
  })
  const uncovered = () =>
    grid()?.rows.some((row) => row.cells.some((cell) => cell.level === null)) ?? false
  const total = () => (byHour() ?? []).flat().reduce((sum, count) => sum + count, 0)
  const note = () => {
    const peak = rateLimitPeak(byHour() ?? [])
    if (peak !== undefined) {
      return `Worst hour · ${peak.weekday} ${String(peak.hour).padStart(2, "0")}:00 UTC · ${formatCount(peak.count)}`
    }
    // Under partial coverage a zero is only what the retained rows show, not a clean window.
    return props.failures.partial
      ? "No provider quota limits recorded in the retained attempts"
      : "No provider quota limits recorded in this window"
  }
  // Said on every render: a caller hitting its own key cap (429 too) would otherwise go looking
  // for it here.
  const caveat = () =>
    [
      props.failures.partial
        ? "A floor: these counts cover retained attempts only, and older rate limits are unavailable."
        : undefined,
      "Provider quota limits only — a caller's own key limits (key throttled) are not in this grid.",
    ]
      .filter((line) => line !== undefined)
      .join(" ")

  return (
    <Show when={grid()}>
      {(drawn) => (
        <UsageHeatmap
          caveat={caveat()}
          grid={drawn()}
          hint="Hover or focus an hour for its count · hours are UTC"
          note={note()}
          outsideKey={uncovered()}
          ramp="errors"
          title={`When rate limits hit · ${props.windowLabel.toLowerCase()} by UTC hour`}
          total={`${formatCount(total())} rate limited`}
        />
      )}
    </Show>
  )
}
