import { createMemo } from "solid-js"
import {
  type UsageDimension,
  type UsageSummary,
  type UsageWindow,
  usageWindowLabel,
} from "../api/usage"
import { loadedData } from "../loaded"
import { indexUsage, type UsageRowSummary } from "../usage-index"
import { useUsageSummary } from "./usage"

/** The two dimensions that have a table of their own. Narrowed, so no caller can pass a third. */
export type TableUsageDimension = Extract<UsageDimension, "key" | "account">

/** What a table needs to render a usage column, in the props the tables take. */
export interface TableUsage {
  readonly usage: ReadonlyMap<string, UsageRowSummary>
  readonly usageBucket: "hour" | "day"
  /** No figures to show: the read is in flight, or it failed and nothing was ever loaded. */
  readonly usageLoading: boolean
  /** The server listed only the busiest members, so an id missing from `usage` is not a zero. */
  readonly usageTruncated: boolean
}

/**
 * Whether one member's figures are unknown, so its cell prints a dash. A zero is a measurement:
 * only a complete breakdown may say it about a member it does not list.
 */
export function usageUnknown(
  table: Pick<TableUsage, "usage" | "usageLoading" | "usageTruncated">,
  id: string,
): boolean {
  return table.usageLoading || (table.usageTruncated && !table.usage.has(id))
}

/**
 * The window the keys and accounts tables report over.
 *
 * Fixed, and deliberately not a per-table picker: those tables answer "which key is busy" and
 * "which account is carrying the load", and the usage screen is where a window is chosen. Two
 * window controls on two screens is how they come to disagree about what "this week" means.
 */
export const TABLE_USAGE_WINDOW: UsageWindow = "7d"

/**
 * The tables' usage-column header names this window. A constant, not a prop: a header threaded
 * through the reactive usage object made every summary refetch rebuild every column — and with
 * them every `<td>` in every row, wiping a half-typed input.
 */
export const TABLE_USAGE_WINDOW_LABEL = usageWindowLabel(TABLE_USAGE_WINDOW)

/** What `coverage.breakdown.truncated` calls each table's dimension. */
const TRUNCATION_NAMES = {
  key: "apiKeyId",
  account: "accountId",
} as const satisfies Record<TableUsageDimension, string>

/**
 * Usage for one dimension, ready to spread onto a table.
 *
 * Shared by the keys and accounts tables because the wiring was identical in both and the risk is
 * that it stops being: the same cache key means opening one table after the other — or after the
 * usage screen — is a cache hit rather than a second aggregate over the same `UsageRecord` rows.
 * That key is the unfiltered one, `["usage", "summary", "7d"]`: these tables pass no filters, and
 * the Usage page's own filters join its key without ever renaming this one.
 */
export function useTableUsage(dimension: TableUsageDimension): () => TableUsage {
  const summary = useUsageSummary(() => TABLE_USAGE_WINDOW)
  const data = () => loadedData(summary)
  const index = createMemo(() => indexUsage(rowsFor(data(), dimension)))

  return () => ({
    usage: index(),
    usageBucket: data()?.bucket ?? "day",
    usageLoading: data() === undefined,
    usageTruncated:
      data()?.coverage.breakdown.truncated.includes(TRUNCATION_NAMES[dimension]) ?? false,
  })
}

/** A `switch` with no `default`: a third table dimension fails the build rather than silently
 * rendering the accounts breakdown under a keys table. */
function rowsFor(summary: UsageSummary | undefined, dimension: TableUsageDimension) {
  if (summary === undefined) return []
  switch (dimension) {
    case "key":
      return summary.byKey
    case "account":
      return summary.byAccount
  }
}
