import type { UsageOutcome } from "@multi-ai-router/core"
import type { FailureCount } from "../failure-classes"
import { request } from "./client"
import type { KeyOwnerKind } from "./types"
import type {
  UsageBreakdownRow,
  UsageCoverage,
  UsageFailureSplit,
  UsageRange,
  UsageSummary,
  UsageTotals,
  UsageWindowLabel,
} from "./usage"
import { NO_USAGE_FILTERS, type UsageFilters, usageRequestParams } from "./usage-params"

// ------------------------------------------------------------------ the wire

/** Exactly what `GET /api/admin/usage` returns. Parsed into the types above. */
interface WireTotals {
  readonly requests: number
  readonly attempts: number
  readonly errors: number
  readonly tokensIn: number
  readonly tokensOut: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly costMetered: string
  readonly costNotional: string
  readonly unpriced: {
    readonly attempts: number | null
    readonly since: string
  }
}

/** `unassigned` exists only on the owner and tool breakdowns; the others never carry it. */
type WireNote = "deleted" | "none" | "unassigned" | null

interface WireRow {
  readonly id: string | null
  readonly label: string | null
  readonly note: WireNote
  readonly totals: WireTotals
  readonly latencyP50Ms: number | null
  readonly latencyP95Ms: number | null
  readonly routerOverheadP95Ms: number | null
  readonly series: readonly number[]
}

/** `retired`: the key survives only as a tombstone. Present on `byKey` rows alone. */
interface WireKeyRow extends WireRow {
  readonly retired: boolean
}

/** `ownerKind` is null on the buckets and on an owner whose key names no kind. `byOwner` alone. */
interface WireOwnerRow extends WireRow {
  readonly ownerKind: KeyOwnerKind | null
}

export interface WireSummary {
  readonly coverage: UsageCoverage
  readonly window: string
  readonly bucket: "hour" | "day"
  readonly from: string
  readonly to: string
  readonly totals: WireTotals
  readonly latency: {
    readonly p50Ms: number | null
    readonly p95Ms: number | null
    readonly routerOverheadP95Ms: number | null
    readonly ttfbP95Ms: number | null
  }
  readonly failures: {
    readonly attempts: number
    readonly errors: number
    readonly partial: boolean
    readonly byOutcome: readonly { readonly outcome: UsageOutcome; readonly attempts: number }[]
    /** 7 × 24 `quota_exhausted` counts, Monday first, hour 0 UTC first. The server always sends
     *  it; optional only so hand-built fixtures that predate it stay valid. */
    readonly quotaExhaustedByHour?: readonly (readonly number[])[]
  }
  readonly axis: readonly string[]
  readonly series: readonly {
    readonly at: string
    readonly requests: number
    readonly attempts: number
    readonly errors: number
    /** Numeric text, like every cost. The server always sends both; optional only so hand-built
     *  fixtures that predate them stay valid. */
    readonly costMetered?: string
    readonly costNotional?: string
  }[]
  readonly byKey: readonly WireKeyRow[]
  readonly byAccount: readonly WireRow[]
  readonly byPool: readonly WireRow[]
  readonly byModel: readonly WireRow[]
  readonly byOwner: readonly WireOwnerRow[]
  readonly byTool: readonly WireRow[]
}

export async function fetchUsageSummary(
  range: UsageRange,
  filters: UsageFilters = NO_USAGE_FILTERS,
): Promise<UsageSummary> {
  const query = usageRequestParams(range, filters)
  const wire = await request<WireSummary>({ method: "GET", path: "/usage", query })

  return {
    // The server is the one source of truth for what it actually resolved the request to — a
    // custom range comes back labelled `"custom"`, a named window echoes its own name.
    window: wire.window as UsageWindowLabel,
    bucket: wire.bucket,
    from: wire.from,
    to: wire.to,
    totals: {
      ...parseTotals(wire.totals),
      // Null carried through, never `?? 0`: the server's null means "nothing measured", and the
      // render's contract is a dash for that — "0 ms" on the overhead tile is a perfect result.
      latencyP50Ms: wire.latency.p50Ms,
      latencyP95Ms: wire.latency.p95Ms,
      routerOverheadP95Ms: wire.latency.routerOverheadP95Ms,
      ttfbP95Ms: wire.latency.ttfbP95Ms,
    },
    failures: parseFailures(wire.failures),
    coverage: wire.coverage,
    series: wire.series.map((point) => ({
      at: point.at,
      requests: point.requests,
      attempts: point.attempts,
      errors: point.errors,
      // Absent stays absent: a missing spend is not a zero spend.
      ...(point.costMetered === undefined ? {} : { costMetered: Number(point.costMetered) }),
      ...(point.costNotional === undefined ? {} : { costNotional: Number(point.costNotional) }),
    })),
    byKey: wire.byKey.map((row) => ({ ...toRow(row), retired: row.retired })),
    byAccount: wire.byAccount.map(toRow),
    byPool: wire.byPool.map(toRow),
    byModel: wire.byModel.map(toRow),
    byOwner: wire.byOwner.map(toOwnerRow),
    byTool: wire.byTool.map(toRow),
  }
}

/**
 * Narrows the split to what it can actually contain.
 *
 * `success` is dropped rather than trusted to be absent: the server filters it,
 * and one filter at the edge is cheaper than a `success` branch in every
 * consumer of the type. `errors` is recomputed from the rows that survived, so
 * the headline figure and the rows under it can never disagree.
 */
function parseFailures(failures: WireSummary["failures"]): UsageFailureSplit {
  const byOutcome = failures.byOutcome.filter(
    (row): row is FailureCount => row.outcome !== "success",
  )
  return {
    attempts: failures.attempts,
    errors: byOutcome.reduce((sum, row) => sum + row.attempts, 0),
    partial: failures.partial,
    byOutcome,
    ...(failures.quotaExhaustedByHour === undefined
      ? {}
      : { quotaExhaustedByHour: failures.quotaExhaustedByHour }),
  }
}

function parseTotals(
  totals: WireTotals,
): Omit<UsageTotals, "latencyP50Ms" | "latencyP95Ms" | "routerOverheadP95Ms" | "ttfbP95Ms"> {
  return {
    requests: totals.requests,
    attempts: totals.attempts,
    errors: totals.errors,
    tokensIn: totals.tokensIn,
    tokensOut: totals.tokensOut,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    costMetered: Number(totals.costMetered),
    costNotional: Number(totals.costNotional),
    unpriced: totals.unpriced,
  }
}

/**
 * A missing label is rendered, never hidden. `null` becomes an explicit word so a table cell is
 * never blank and a reader never has to guess whether a row is broken or simply unattributed.
 */
function toRow(row: WireRow): UsageBreakdownRow {
  return {
    id: row.id ?? `none-${row.note ?? "unknown"}`,
    label: row.label ?? bucketLabel(row.note),
    note: noteFor(row),
    series: row.series,
    totals: {
      ...parseTotals(row.totals),
      // Null carried through — see `fetchUsageSummary`. A quiet row renders a dash, not "0 ms".
      latencyP50Ms: row.latencyP50Ms,
      latencyP95Ms: row.latencyP95Ms,
      routerOverheadP95Ms: row.routerOverheadP95Ms,
      // Not tracked per breakdown row on the wire, only for the summary as a whole — a per-row
      // TTFT would need a percentile scan per key/account/pool/model, which nobody has asked
      // for. Null, because "not tracked" is precisely what null means here; a zero would claim
      // this row's first byte arrived instantly.
      ttfbP95Ms: null,
    },
  }
}

/**
 * An owner row names its owner by slug; the kind rides beside it because a person and a service
 * can share one. A key that names no kind reads `unknown`, never silently a person. Buckets have no
 * owner, so they carry no kind at all.
 */
function toOwnerRow(row: WireOwnerRow): UsageBreakdownRow {
  const base = toRow(row)
  return row.note === null ? { ...base, ownerKind: row.ownerKind ?? "unknown" } : base
}

/** Each bucket reads as its own word: `unassigned` (a key with no owner) is not `none` (no key). */
function bucketLabel(note: WireNote): string {
  switch (note) {
    case "deleted":
      return "(deleted)"
    case "unassigned":
      return "(unassigned)"
    case "none":
    case null:
      return "(none)"
  }
}

function noteFor(row: WireRow): string {
  switch (row.note) {
    case "deleted":
      return "no longer exists"
    case "none":
      return "not attributed"
    case "unassigned":
      return "not set on the key"
    case null:
      return ""
  }
}
