import { createMemo, createSignal, Show } from "solid-js"
import { PageHeader } from "../components/PageHeader"
import { QueryBoundary } from "../components/QueryBoundary"
import { TableSkeleton } from "../components/TableSkeleton"
import { type UsageDimension, usageSummaryWindowLabel } from "../lib/api/usage"
import { NO_USAGE_FILTERS } from "../lib/api/usage-params"
import { createNow } from "../lib/clock"
import { loadedData } from "../lib/loaded"
import { useAllAccounts } from "../lib/queries/accounts"
import { useUsageSummary } from "../lib/queries/usage"
import { usageFilterOptions, withSelected } from "../lib/usage-filter-options"
import { UsageByDimension } from "./usage/UsageByDimension"
import { UsageCalendar, UsageChartCard, usageCalendarView } from "./usage/UsageCalendar"
import { UsageCoverage } from "./usage/UsageCoverage"
import { UsageExport } from "./usage/UsageExport"
import { UsageFailures } from "./usage/UsageFailures"
import { UsageFold } from "./usage/UsageFold"
import { UsageMore } from "./usage/UsageMore"
import { UsageQuota } from "./usage/UsageQuota"
import { UsageRateLimitHours } from "./usage/UsageRateLimitHours"
import { UsageRecent } from "./usage/UsageRecent"
import { UsageTiles } from "./usage/UsageTiles"
import { UsageWindowPicker } from "./usage/UsageWindowPicker"
import { useUsageUrlState } from "./usage/usage-url-state"

/**
 * Usage as a calendar (direction E): time is the axis, so a bad day stands out.
 *
 * Top to bottom: the window and Export CSV; "More" (custom range, filters, weekly reports); four
 * headline tiles (the quieter measures folded under them); the daily heatmaps; rate limits by UTC
 * hour; failures grouped by what fixes them. Under the fold, one control each: quota by account,
 * the line chart (when the heatmaps took its place), the breakdowns per key/owner/tool/account/
 * pool/model, and the live request feed. How the figures are counted is folded too; its warnings
 * are not.
 *
 * Every figure is measured: `GET /api/admin/usage` aggregates the `UsageRecord` rows the router
 * writes off the request path. **Metered and notional spend are shown apart and never summed**,
 * here and in every child. Quota is its own section rather than a column: a subscription's limit
 * is a window, not a currency.
 *
 * The window and the owner, tool and model filters live in the URL (`usage-url-state.ts`), so a
 * view can be linked to; the figures, the Export CSV link and the filter options all read that
 * one state.
 *
 * The reports (inside "More") and the live feed sit outside the summary's `QueryBoundary`, each
 * with its own query and error state, so a failing summary cannot take the diagnosis down with it.
 */
export default function UsageRoute() {
  const now = createNow(30_000)
  const url = useUsageUrlState()
  const summary = useUsageSummary(url.range, url.filters)
  // The options come from the unfiltered read of the same window: filtered, they would shrink to
  // the current selection. With no filter set this is the very query above, so it costs nothing.
  const everything = useUsageSummary(url.range, () => NO_USAGE_FILTERS)
  const options = createMemo(() =>
    withSelected(usageFilterOptions(loadedData(everything)), url.filters()),
  )
  const accounts = useAllAccounts()
  // Held out here because everything under the boundary is rebuilt for each window and filter.
  const [dimension, setDimension] = createSignal<UsageDimension>("key")
  const kept = new Set<string>()

  return (
    <>
      <PageHeader
        actions={
          <>
            {/* The export reads the range and filters the summary reads: the file is the view. */}
            <UsageExport filters={url.filters()} range={url.range()} />
            <UsageWindowPicker onSelect={url.setRange} range={url.range()} />
          </>
        }
        subtitle="Who burned what — and, in the live feed below, which request failed and why."
        title="Usage"
      />

      <UsageMore
        filters={url.filters()}
        onFilters={url.setFilters}
        onRange={url.setRange}
        options={options()}
        range={url.range()}
      />

      <QueryBoundary
        errorTitle="Usage could not be loaded"
        loading={<TableSkeleton label="Loading usage" rows={5} />}
        query={summary}
      >
        {(data) => (
          <>
            <UsageCoverage kept={kept} summary={data()} />
            <UsageTiles data={data()} kept={kept} />
            <UsageCalendar data={data()} />
            <UsageRateLimitHours
              bounds={data()}
              failures={data().failures}
              windowLabel={usageSummaryWindowLabel(data().window)}
            />

            {/* Directly under the calendar: the error-rate tile is the figure an operator stops
                on, and this is the sentence that follows it. */}
            <UsageFailures
              failures={data().failures}
              windowLabel={usageSummaryWindowLabel(data().window)}
            />

            {/* Quota per window lives on the Accounts cards and the Overview timeline now. */}
            <UsageFold hint="every window, per account" kept={kept} summary="Quota by account">
              <UsageQuota
                accounts={loadedData(accounts) ?? []}
                failed={accounts.isError}
                nowMs={now()}
              />
            </UsageFold>

            {/* The chart is drawn in the calendar's place when the window has no daily grain;
                otherwise it waits here, so attempts against requests is never off the page. */}
            <Show when={usageCalendarView(data()) === "heatmaps"}>
              <UsageFold kept={kept} summary="Requests, attempts and errors over time">
                <UsageChartCard data={data()} />
              </UsageFold>
            </Show>

            <UsageFold
              hint="key, owner, tool, account, pool, model"
              kept={kept}
              summary="Breakdowns and top spenders"
            >
              <UsageByDimension data={data()} dimension={dimension()} onDimension={setDimension} />
            </UsageFold>
          </>
        )}
      </QueryBoundary>

      {/* Mounted on first open: the feed polls, and a folded feed nobody reads should not. */}
      <UsageFold hint="the last attempts, as they happened" lazy summary="Live request feed">
        <UsageRecent />
      </UsageFold>
    </>
  )
}
