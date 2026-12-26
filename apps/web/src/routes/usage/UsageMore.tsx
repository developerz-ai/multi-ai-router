import type { UsageRange } from "../../lib/api/usage"
import { isCustomRange } from "../../lib/api/usage"
import { type UsageFilters as Filters, hasUsageFilters } from "../../lib/api/usage-params"
import type { UsageFilterOptions } from "../../lib/usage-filter-options"
import { UsageCustomRange } from "./UsageCustomRange"
import { UsageFilters } from "./UsageFilters"
import { UsageFold } from "./UsageFold"
import { UsageReports } from "./UsageReports"

export interface UsageMoreProps {
  readonly range: UsageRange
  readonly filters: Filters
  readonly options: UsageFilterOptions
  readonly onRange: (range: UsageRange) => void
  readonly onFilters: (filters: Filters) => void
}

/**
 * "More": the custom range, the owner/tool/model filters and the weekly reports, folded under the
 * header. Their URL state is untouched — and a deep link carrying a custom range or a filter
 * opens the fold on arrival, so a view narrowed by a link never hides what narrowed it.
 *
 * The reports sit outside the summary's `QueryBoundary` on purpose (they have their own query and
 * error state), so a failing summary cannot take them down.
 */
export function UsageMore(props: UsageMoreProps) {
  const narrowed = () => isCustomRange(props.range) || hasUsageFilters(props.filters)
  return (
    <UsageFold
      hint={narrowed() ? "custom range or filters active" : "custom range, filters, weekly reports"}
      initiallyOpen={narrowed()}
      summary="More"
    >
      <UsageCustomRange onApply={props.onRange} range={props.range} />
      <UsageFilters filters={props.filters} onChange={props.onFilters} options={props.options} />
      <UsageReports />
    </UsageFold>
  )
}
