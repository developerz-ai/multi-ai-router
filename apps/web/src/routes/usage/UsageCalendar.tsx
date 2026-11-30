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
          grid={calendarGrid(buildCalendar(requests(), describeCount("requests")))}
          hint={HINT}
          note={peakNote("Busiest day", requests(), formatCount, "No requests in this window")}
          outsideKey
          ramp="heat"
          title="Requests per day"
          total={`${formatCount(sum(requests()))} requests`}
        />
        <Show when={spend()}>{(days) => <SpendHeatmap days={days()} />}</Show>
        <UsageHeatmap
          grid={calendarGrid(buildCalendar(errors(), describeCount("errors")))}
          hint={HINT}
          note={peakNote(
            "Worst day",
            errors(),
            (value) => `${formatCount(value)} failed`,
            "No failures in this window",
          )}
          outsideKey
          ramp="errors"
          title="Errors per day"
          total={`${formatCount(sum(errors()))} failed`}
        />
      </section>
    </Show>
  )
}

function SpendHeatmap(props: { readonly days: readonly SpendPoint[] }) {
  const notional = () => props.days.reduce((total, day) => total + day.notional, 0)
  return (
    <UsageHeatmap
      grid={calendarGrid(buildCalendar(props.days, describeSpend))}
      hint={HINT}
      note={peakNote("Highest", props.days, formatCost, "No metered spend in this window")}
      outsideKey
      ramp="heat"
      title="Metered spend per day"
      // Two figures side by side, never one: notional is not money anyone was billed.
      total={`${formatCost(sum(props.days))} metered · ${formatCost(notional())} notional`}
    />
  )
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
