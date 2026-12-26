import type {
  UsageDimension,
  UsageFilter,
  UsageHistoryRepository,
  UsageReadRepository,
} from "@multi-ai-router/db"
import { axisBucketWidth, buildAxis } from "./axis"
import { attributionOf, ownerRows, toolRows } from "./buckets"
import { foldFailures } from "./failures"
import { groupLatencies, groupSeriesBy } from "./group-reads"
import { foldOutcomeScan } from "./outcome-scan"
import { resolveReadWindow } from "./read-window"
import { groupedFacts, type SummaryFactsReader } from "./summary-facts"
import { alignSeries, breakdownRow, groupSeries, keyNames, label } from "./summary-view"
import type { UsageLabelSets, UsageSummary } from "./types"
import type { UsageWindowQuery } from "./window"

const dimensions: readonly UsageDimension[] = [
  "apiKeyId",
  "accountId",
  "poolId",
  "model",
  "owner",
  "tool",
]

export async function readSummary(
  deps: {
    history: UsageHistoryRepository
    raw: UsageReadRepository
    labels: UsageLabelSets
    now: () => Date
    maxChartPoints?: number
    breakdownMaxRows?: number
    /** Totals + per-dimension breakdowns. Absent: one `GROUPING SETS` statement (`groupedFacts`). */
    facts?: SummaryFactsReader
  },
  query: UsageWindowQuery,
  filter: UsageFilter,
): Promise<UsageSummary> {
  const window = await resolveReadWindow(deps.history, query)
  // Unfiltered on purpose: coverage asks "is any history in this window legacy", and a superset can
  // only over-report `incomplete`, the safe direction (docs/idea/08-observability.md).
  const coverage = await deps.history.coverage(window)
  const maxChartPoints = deps.maxChartPoints ?? 400
  const maxRows = deps.breakdownMaxRows ?? 100
  const width = axisBucketWidth(window, maxChartPoints)
  // One mapping for every owner/tool query below, so their group keys cannot disagree.
  const attribution = attributionOf(deps.labels.keys)
  const readFacts = deps.facts ?? groupedFacts(deps.history)
  const [{ totals, breakdowns: rows }, latency, series, outcomes] = await Promise.all([
    readFacts({ window, filter, dimensions, limit: maxRows + 1, attribution }),
    deps.raw.latency(window, filter),
    deps.history.series(window, window.bucket, width, filter),
    deps.raw.outcomes(window, filter),
  ])
  const axis = buildAxis(window, width)
  const scan = foldOutcomeScan(outcomes)
  const retainedAttempts = scan.outcomes.reduce((sum, row) => sum + row.attempts, 0)
  const incomplete = coverage.legacy || retainedAttempts > totals.attempts
  const failures = {
    ...foldFailures(scan.outcomes, totals.attempts, incomplete),
    quotaExhaustedByHour: scan.quotaExhaustedByHour,
  }
  const selected = rows.map((group) => group.slice(0, maxRows))
  const diagnostics = await groupLatencies(
    deps.raw,
    window,
    dimensions,
    selected.map((group) => group.map((row) => row.id)),
    maxRows,
    filter,
    attribution,
  )
  const limited = selected.map((group, index) => {
    const measured = new Map((diagnostics[index] ?? []).map((row) => [row.id, row]))
    return group.map((row) => ({
      ...row,
      latencyP50Ms: measured.get(row.id)?.latencyP50Ms ?? null,
      latencyP95Ms: measured.get(row.id)?.latencyP95Ms ?? null,
      routerOverheadP95Ms: measured.get(row.id)?.routerOverheadP95Ms ?? null,
    }))
  })
  const seriesByDimension = await groupSeriesBy(
    deps.history,
    window,
    window.bucket,
    dimensions,
    width,
    limited.map((group) => group.map((row) => row.id)),
    filter,
    attribution,
  )
  const [keys, accounts, pools, models, owners, tools] = limited
  const [keySeries, accountSeries, poolSeries, modelSeries, ownerSeries, toolSeries] =
    seriesByDimension.map((points) => groupSeries(axis, points))
  return {
    window: window.label,
    bucket: window.bucket,
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    totals,
    latency,
    failures,
    coverage: {
      timeBasis: "event-time",
      requestsBasis: coverage.legacy ? "mixed-legacy" : "terminal",
      historicalPrecision: "day",
      legacy: coverage.legacy,
      incomplete,
      wholeDays: window.wholeDays,
      bucketWidth: width,
      maxChartPoints,
      retainedDetail: {
        from: coverage.rawFrom?.toISOString() ?? null,
        to: coverage.rawTo?.toISOString() ?? null,
        attempts: failures.attempts,
        totalAttempts: totals.attempts,
        partial: failures.partial,
      },
      breakdown: {
        maxRows,
        truncated: dimensions.filter((_, i) => (rows[i]?.length ?? 0) > maxRows),
      },
    },
    axis,
    series: alignSeries(axis, series),
    byKey: label(keys ?? [], keyNames(deps.labels.keys), axis, keySeries ?? new Map()).map(
      (row) => ({
        ...row,
        retired: row.id !== null && deps.labels.keys.get(row.id)?.retired === true,
      }),
    ),
    byAccount: label(accounts ?? [], deps.labels.accounts, axis, accountSeries ?? new Map()),
    byPool: label(pools ?? [], deps.labels.pools, axis, poolSeries ?? new Map()),
    byModel: (models ?? []).map((row) => ({
      ...breakdownRow(row, axis, modelSeries ?? new Map()),
      label: row.id,
      note: row.id === null ? "none" : null,
    })),
    byOwner: ownerRows(owners ?? [], axis, ownerSeries ?? new Map()),
    byTool: toolRows(tools ?? [], axis, toolSeries ?? new Map()),
  }
}
