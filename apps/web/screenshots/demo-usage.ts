import type { UsageOutcome } from "@multi-ai-router/core"
import type { WireSummary } from "../src/lib/api/usage-wire"
import { DAY, iso, NOW, seeded, TODAY } from "./demo-time"
import { ACCOUNTS, KEYS, type KeySlice, MODELS, POOLS, type Slice } from "./demo-usage-slices"

// `GET /usage` for the demo fleet: invented traffic, generated from a fixed seed so every run
// draws the same calendar. Busy weekdays, quiet weekends, one bad day, and rate limits that cluster
// in the afternoon UTC — the patterns the heatmaps exist to make visible. Metered and notional
// spend are generated apart and never summed, as the console shows them.

type Wire = WireSummary
type Totals = Wire["totals"]

/** Days per named window; `today` and `lifetime` are not screenshotted but must still answer. */
const WINDOW_DAYS: Readonly<Record<string, number>> = { today: 1, "7d": 7, "30d": 30, lifetime: 30 }

/** The day errors spiked (an upstream incident), counted back from today. */
const INCIDENT_DAYS_AGO = 9

interface Day {
  readonly at: string
  readonly requests: number
  readonly errors: number
}

function days(count: number): readonly Day[] {
  const random = seeded(2026)
  return Array.from({ length: count }, (_, i) => {
    const ago = count - 1 - i
    const start = TODAY - ago * DAY
    const weekday = new Date(start).getUTCDay()
    const weekend = weekday === 0 || weekday === 6
    const base = weekend ? 700 : 2_600
    // Today is only partly elapsed, so its bucket is proportionally smaller.
    const elapsed = ago === 0 ? (NOW - TODAY) / DAY : 1
    const requests = Math.round(base * (0.8 + random() * 0.4) * (1 + i * 0.008) * elapsed)
    const errorRate = ago === INCIDENT_DAYS_AGO ? 0.09 : 0.008 + random() * 0.012
    return { at: new Date(start).toISOString(), requests, errors: Math.round(requests * errorRate) }
  })
}

/** Dollars per request, by billing basis: metered API spend, and notional list-price value. */
const PRICE = { metered: 0.055, subscription: 0.118 } as const

const money = (value: number): string => value.toFixed(2)

function totals(requests: number, errors: number, metered: number, notional: number): Totals {
  return {
    requests,
    attempts: Math.round(requests * 1.04),
    errors,
    tokensIn: requests * 6_480,
    tokensOut: requests * 1_150,
    cacheReadTokens: requests * 21_300,
    cacheWriteTokens: requests * 2_050,
    costMetered: money(metered),
    costNotional: money(notional),
    unpriced: { attempts: 0, since: "2026-01-01" },
  }
}

/** A slice's requests per day: its share of each day it was in use, zero after its last use. */
function sliceCounts(series: readonly Day[], slice: Slice): readonly number[] {
  const quietAfter = slice.lastUsedDaysAgo ?? 0
  return series.map((d, i) =>
    series.length - 1 - i >= quietAfter ? Math.round(d.requests * slice.share) : 0,
  )
}

/** One breakdown row, its spend split metered/notional by the slice's own fraction. */
function row(series: readonly Day[], slice: Slice) {
  const counts = sliceCounts(series, slice)
  const requests = counts.reduce((s, n) => s + n, 0)
  const errors = Math.round(
    series.reduce(
      (s, d, i) => s + (d.requests === 0 ? 0 : (d.errors * (counts[i] ?? 0)) / d.requests),
      0,
    ),
  )
  return {
    id: slice.id,
    label: slice.label,
    note: null,
    totals: totals(
      requests,
      errors,
      requests * slice.metered * PRICE.metered,
      requests * (1 - slice.metered) * PRICE.subscription,
    ),
    latencyP50Ms: 1_400 + Math.round(slice.share * 900),
    latencyP95Ms: 7_200 + Math.round(slice.share * 4_000),
    routerOverheadP95Ms: 2,
    series: counts,
  }
}

/** The daily spend the whole fleet reports: every key's day, priced by that key's reach. */
function daySpend(series: readonly Day[], i: number, basis: "metered" | "subscription"): number {
  return KEYS.reduce((sum, k) => {
    const count = sliceCounts(series, k)[i] ?? 0
    const part = basis === "metered" ? k.metered : 1 - k.metered
    return sum + count * part * PRICE[basis]
  }, 0)
}

/** Owners and tools are the keys' attribution labels, summed. */
function groupBy(series: readonly Day[], pick: (k: KeySlice) => string | null) {
  const groups = new Map<string, KeySlice[]>()
  for (const k of KEYS) {
    const name = pick(k)
    if (name !== null) groups.set(name, [...(groups.get(name) ?? []), k])
  }
  return [...groups].map(([name, members]) => {
    const share = members.reduce((s, k) => s + k.share, 0)
    const metered = members.reduce((s, k) => s + k.share * k.metered, 0) / share
    return { name, members, row: row(series, { id: name, label: name, share, metered }) }
  })
}

/** Rate limits by UTC weekday (Monday first) × hour: an afternoon band on working days. */
function rateLimitGrid(total: number): number[][] {
  const weight = (weekday: number, hour: number): number => {
    const working = weekday < 5
    const afternoon = hour >= 13 && hour <= 17 ? 6 : hour >= 9 && hour <= 20 ? 2 : 0.2
    return (working ? 1 : 0.15) * afternoon * (1 + ((weekday * 7 + hour * 3) % 5) / 4)
  }
  const weights = Array.from({ length: 7 }, (_, d) =>
    Array.from({ length: 24 }, (_, h) => weight(d, h)),
  )
  const sum = weights.flat().reduce((s, w) => s + w, 0)
  return weights.map((day) => day.map((w) => Math.round((w / sum) * total)))
}

/** `GET /usage?window=…` for the demo fleet; `custom` is a range that cuts a day already purged. */
export function demoUsage(window: string): WireSummary {
  const count = WINDOW_DAYS[window] ?? 30
  const series = days(count)
  // Every request arrives on some key, so the fleet's day is the sum of its keys' days: a key
  // that went quiet takes its traffic with it.
  const keyed = series.map((_, i) => KEYS.reduce((s, k) => s + (sliceCounts(series, k)[i] ?? 0), 0))
  const requests = keyed.reduce((s, n) => s + n, 0)
  const errors = series.reduce((s, d) => s + d.errors, 0)
  const grid = rateLimitGrid(Math.round(errors * 0.52))
  const quota = grid.flat().reduce((s, n) => s + n, 0)
  const rest = errors - quota
  const outcomes: readonly (readonly [UsageOutcome, number])[] = [
    ["quota_exhausted", quota],
    ["upstream_error", Math.round(rest * 0.46)],
    ["upstream_timeout", Math.round(rest * 0.24)],
    ["client_error", Math.round(rest * 0.18)],
    [
      "key_rate_limited",
      rest - Math.round(rest * 0.46) - Math.round(rest * 0.24) - Math.round(rest * 0.18),
    ],
  ]
  const from = series[0]?.at ?? iso(-count * DAY)
  const metered = series.reduce((s, _, i) => s + daySpend(series, i, "metered"), 0)
  const notional = series.reduce((s, _, i) => s + daySpend(series, i, "subscription"), 0)

  return {
    coverage: {
      timeBasis: "event-time",
      requestsBasis: "terminal",
      historicalPrecision: "day",
      legacy: false,
      incomplete: false,
      wholeDays: window === "custom",
      bucketWidth: 1,
      maxChartPoints: 240,
      retainedDetail: {
        from,
        to: iso(0),
        attempts: Math.round(requests * 1.04),
        totalAttempts: Math.round(requests * 1.04),
        partial: false,
      },
      breakdown: { maxRows: 20, truncated: [] },
    },
    window,
    bucket: "day",
    from,
    to: iso(0),
    totals: totals(requests, errors, metered, notional),
    latency: { p50Ms: 1_480, p95Ms: 8_900, routerOverheadP95Ms: 2, ttfbP95Ms: 1_320 },
    failures: {
      attempts: Math.round(requests * 1.04),
      errors,
      partial: false,
      byOutcome: outcomes.map(([outcome, attempts]) => ({ outcome, attempts })),
      quotaExhaustedByHour: grid,
    },
    axis: series.map((d) => d.at),
    series: series.map((d, i) => ({
      at: d.at,
      requests: keyed[i] ?? 0,
      attempts: Math.round((keyed[i] ?? 0) * 1.04),
      errors: d.errors,
      costMetered: money(daySpend(series, i, "metered")),
      costNotional: money(daySpend(series, i, "subscription")),
    })),
    byKey: KEYS.map((k) => ({ ...row(series, k), retired: false })),
    byAccount: ACCOUNTS.map((a) => row(series, { ...a, metered: a.billing === "metered" ? 1 : 0 })),
    byPool: POOLS.map((p) => row(series, p)),
    byModel: MODELS.map((m) => row(series, m)),
    byOwner: groupBy(series, (k) => k.owner?.name ?? null).map((g) => ({
      ...g.row,
      ownerKind: g.members[0]?.owner?.kind ?? null,
    })),
    byTool: groupBy(series, (k) => k.tool).map((g) => g.row),
  }
}
