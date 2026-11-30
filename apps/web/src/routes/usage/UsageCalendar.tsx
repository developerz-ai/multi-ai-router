import { createMemo, Show } from "solid-js"
import type { UsageSummary } from "../../lib/api/usage"
import { usageSummaryWindowLabel } from "../../lib/api/usage"
import { formatCost, formatCount } from "../../lib/format"
import {
  buildCalendar,
  type CalendarPoint,
  type CalendarView,
  calendarPeak,
  calendarView,
  dayLabel,
  describeCount,
  describeSpend,
  type SpendPoint,
  spendDays,
} from "../../lib/usage-calendar"
import { calendarGrid } from "../../lib/usage-heat-grid"
import styles from "./UsageCalendar.module.scss"
import { UsageChart } from "./UsageChart"
import { UsageHeatmap } from "./UsageHeatmap"

const HINT = "Hover or focus a day for its value · days are UTC"
/** `coverage.incomplete`: some days lack evidence, so a quiet cell or a total is only a floor. */
const INCOMPLETE =
  "Incomplete: some history in this range lacks evidence — a missing day is not a zero, and every figure is a floor."

/**
 * Time as the axis: a bad day stands out as a dark cell.
 *
 * Three heatmaps — requests, metered spend and errors per day — drawn from the summary's own
 * series. A daily calendar needs one-day buckets, so an hourly window (Today, a short custom
 * range) or a lifetime window long enough to widen its buckets draws the requests/attempts/errors
 * line chart here instead, at its own grain, and says why the calendar is not drawn. With
 * heatmaps drawn, the same chart is under the fold (`UsageRoute`).
 *
 * The spend card levels on metered money and prints notional beside it: two figures, never one.
 */
export function UsageCalendar(props: { readonly data: UsageSummary }) {
  const view = () => usageCalendarView(props.data)
  const incomplete = () => props.data.coverage.incomplete
  const caveat = () => (incomplete() ? INCOMPLETE : undefined)
  const floor = (value: number, figure: string) => floorTotal(incomplete(), value, figure)
  const requests = createMemo(() => pointsOf(props.data, "requests"))
  const errors = createMemo(() => pointsOf(props.data, "errors"))
  const spend = createMemo(() => spendDays(props.data.series))

  return (
    <Show
      fallback={<UsageChartCard data={props.data} reason={view()} />}
      when={view() === "heatmaps"}
    >
      <section aria-label="Daily heatmaps" class={styles.heatmaps}>
        <UsageHeatmap
          caveat={caveat()}
          grid={calendarGrid(buildCalendar(requests(), describeCount("requests")))}
          hint={HINT}
          note={peakNote("Busiest day", requests(), formatCount, silent("requests", incomplete()))}
          outsideKey
          ramp="heat"
          title="Requests per day"
          total={floor(sum(requests()), `${formatCount(sum(requests()))} requests`)}
        />
        <Show when={spend()}>
          {(days) => <SpendHeatmap caveat={caveat()} days={days()} incomplete={incomplete()} />}
        </Show>
        <UsageHeatmap
          caveat={caveat()}
          grid={calendarGrid(buildCalendar(errors(), describeCount("errors")))}
          hint={HINT}
          note={peakNote(
            "Worst day",
            errors(),
            (value) => `${formatCount(value)} failed`,
            silent("failures", incomplete()),
          )}
          outsideKey
          ramp="errors"
          title="Errors per day"
          total={floor(sum(errors()), `${formatCount(sum(errors()))} failed`)}
        />
      </section>
    </Show>
  )
}

function SpendHeatmap(props: {
  readonly days: readonly SpendPoint[]
  readonly caveat: string | undefined
  readonly incomplete: boolean
}) {
  const notional = () => props.days.reduce((total, day) => total + day.notional, 0)
  const figures = () =>
    `${formatCost(sum(props.days))} metered · ${formatCost(notional())} notional`
  const recorded = () => sum(props.days) + notional()
  return (
    <UsageHeatmap
      caveat={props.caveat}
      grid={calendarGrid(buildCalendar(props.days, describeSpend))}
      hint={HINT}
      note={peakNote("Highest", props.days, formatCost, silent("metered spend", props.incomplete))}
      outsideKey
      ramp="heat"
      title="Metered spend per day"
      // Two figures side by side, never one: notional is not money anyone was billed.
      total={floorTotal(props.incomplete, recorded(), figures())}
    />
  )
}

/** A total under incomplete coverage is a floor, and a recorded zero is "none recorded", never 0. */
function floorTotal(incomplete: boolean, value: number, figure: string): string {
  if (!incomplete) return figure
  return value === 0 ? "None recorded in the available history" : `at least ${figure}`
}

/** What a heatmap with nothing to name says: never a zero when some history is missing. */
function silent(what: string, incomplete: boolean): string {
  return incomplete ? `No ${what} recorded in the available history` : `No ${what} in this window`
}

/** Requests, attempts and errors on one line chart, at the summary's own bucket grain. */
export function UsageChartCard(props: {
  readonly data: UsageSummary
  /** Drawn in the calendar's place: why the daily heatmaps are not. Absent under the fold. */
  readonly reason?: CalendarView
}) {
  const width = () => props.data.coverage.bucketWidth
  const grain = () => `${width()} ${props.data.bucket}${width() === 1 ? "" : "s"}`
  return (
    <section aria-label="Requests, attempts and errors over time" class={styles.chart}>
      <p class={styles.chartLabel}>
        Requests, attempts and errors per {grain()} · {usageSummaryWindowLabel(props.data.window)}
      </p>
      <Show when={props.reason === "coarse"}>
        <p class={styles.hidden}>
          The daily heatmaps — requests, metered spend and errors per day — need one-day buckets;
          this window is bucketed per {grain()}. Pick 7 days or 30 days to see them.
        </p>
      </Show>
      <Show when={props.reason === "empty"}>
        <p class={styles.hidden}>
          The summary returned no buckets for this window, so there are no days to draw.
        </p>
      </Show>
      <UsageChart
        bucket={props.data.bucket}
        bucketWidth={width()}
        incomplete={props.data.coverage.incomplete}
        points={props.data.series}
      />
    </section>
  )
}

/** The calendar slot's view for a summary: the one predicate `UsageRoute` reads too. */
export function usageCalendarView(data: UsageSummary): CalendarView {
  return calendarView(data.bucket, data.coverage.bucketWidth, data.series.length)
}

function pointsOf(data: UsageSummary, key: "requests" | "errors"): readonly CalendarPoint[] {
  return data.series.map((point) => ({ at: point.at, value: point[key] }))
}

function sum(points: readonly CalendarPoint[]): number {
  return points.reduce((total, point) => total + point.value, 0)
}

function peakNote(
  name: string,
  points: readonly CalendarPoint[],
  format: (value: number) => string,
  silent: string,
): string {
  const peak = calendarPeak(points)
  return peak === undefined ? silent : `${name} · ${dayLabel(peak.at)} · ${format(peak.value)}`
}
