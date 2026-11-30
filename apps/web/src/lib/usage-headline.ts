import type { UsageTotals } from "./api/usage"
import { formatCount, formatMillis, formatPercent } from "./format"

/**
 * The sub-lines under the Usage page's four headline tiles. Pure: a function of the totals.
 */

/**
 * Attempts beside requests, and the gap between them. Named as a gap and not as failover: the
 * summary carries no attempt numbers, and attempts − requests also counts first attempts whose
 * request has not settled yet. Floored at zero: rows from before requests were counted at the
 * terminal can show fewer attempts than requests, and a negative gap would be bookkeeping.
 */
export function requestsNote(totals: UsageTotals): string {
  const attempts = `${formatCount(totals.attempts)} attempts`
  if (totals.requests <= 0) return attempts
  const gap = Math.max(0, totals.attempts - totals.requests)
  return `${attempts} · +${formatPercent(gap, totals.requests)} over requests`
}

/**
 * p50, time to first byte and the router's overhead, each a dash when unread. The overhead budget
 * is a p99 (<5 ms, CLAUDE.md non-negotiable 8) and the summary serves only a p95, so no budget is
 * printed beside it: a p95 under 5 ms says nothing about the p99 the budget is written against.
 */
export function latencyNote(totals: UsageTotals): string {
  return [
    `p50 ${formatMillis(totals.latencyP50Ms)}`,
    `TTFB p95 ${formatMillis(totals.ttfbP95Ms)}`,
    `router p95 ${formatMillis(totals.routerOverheadP95Ms)}`,
  ].join(" · ")
}
