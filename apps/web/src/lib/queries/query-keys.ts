import type { AccountListFilter } from "../api/accounts"
import type { AuditQuery } from "../api/audit"
import { isCustomRange, type UsageRange } from "../api/usage"
import { hasUsageFilters, USAGE_FILTER_NAMES, type UsageFilters } from "../api/usage-params"
import type { RecentQuery } from "../api/usage-recent"

// Every cache key in the console, built here and nowhere else.
//
// Structured, not stringly-typed: each resource has a `root` that is a **prefix
// of every key beneath it**, which is what makes `invalidateQueries({ queryKey:
// root })` invalidate the list, the filtered lists and the details in one call.
// A hand-written `["accounts", "list"]` at a call site is how a mutation ends up
// invalidating nothing and the table silently goes stale.
//
// `as const` throughout so a typo in a key is a type error rather than a cache
// miss that looks like a loading spinner.

export const queryKeys = {
  session: () => ["session"] as const,

  /** A client's pending request for a key, by the code its terminal shows. */
  connectRequest: (code: string) => ["connect-request", code] as const,

  accounts: {
    root: () => ["accounts"] as const,
    list: (filter: AccountListFilter) =>
      ["accounts", "list", filter.status ?? null, filter.provider ?? null] as const,
    detail: (id: string) => ["accounts", "detail", id] as const,
    /** One device sign-in attempt, keyed by its expiry so a new attempt never reads the last. */
    connectDevice: (id: string, attempt: string) =>
      ["accounts", "connect-device", id, attempt] as const,
    /** Last re-check per account. Written by the mutation, read by the row. */
    recheck: (id: string) => ["accounts", "recheck", id] as const,
    /** Last "Test now" per account. Own key, own cache-only read — see `useLastTest`. */
    test: (id: string) => ["accounts", "test", id] as const,
    /** Last "Discover models" per account, for the note the row shows after a press. */
    models: (id: string) => ["accounts", "models", id] as const,
  },

  pools: {
    root: () => ["pools"] as const,
    list: () => ["pools", "list"] as const,
    detail: (id: string) => ["pools", "detail", id] as const,
    /** Key vending: per-account lease state, and the recent lease ledger. */
    vendStatus: (id: string) => ["pools", "vend-status", id] as const,
    leases: (id: string, limit: number) => ["pools", "leases", id, limit] as const,
  },

  keys: {
    root: () => ["keys"] as const,
    list: () => ["keys", "list"] as const,
    detail: (id: string) => ["keys", "detail", id] as const,
  },

  providers: {
    root: () => ["providers"] as const,
    list: () => ["providers", "list"] as const,
  },

  usage: {
    root: () => ["usage"] as const,
    /** A custom range is flattened into the key by its own bounds — two different ranges must
     *  never collide on one cache entry just because they are both "custom".
     *
     *  Filters are appended only when one is set, each list sorted, so the unfiltered key stays
     *  exactly `["usage", "summary", "7d"]`: the keys and accounts tables read that entry, and a
     *  second spelling of "no filter" would turn their cache hit into a second aggregate. */
    summary: (range: UsageRange, filters?: UsageFilters) => {
      const base = isCustomRange(range)
        ? (["usage", "summary", "custom", range.from, range.to] as const)
        : (["usage", "summary", range] as const)
      if (filters === undefined || !hasUsageFilters(filters)) return base
      const sorted = Object.fromEntries(
        USAGE_FILTER_NAMES.map((name) => [name, [...filters[name]].sort()]),
      )
      return [...base, sorted] as const
    },
    /** The stored weekly reports list. Its own key: a filter change must not refetch it. */
    reports: () => ["usage", "reports"] as const,
    /** The live feed. Every filter is part of the key, so switching one is a fetch, not a stale table. */
    recent: (query: RecentQuery) =>
      ["usage", "recent", query.limit, query.filter, query.requestId ?? null] as const,
  },

  /** One body carries retention, log level and the price table, so one detail key holds all of it. */
  settings: {
    root: () => ["settings"] as const,
    detail: () => ["settings", "detail"] as const,
  },

  /** Proxy vendors' lists, who uses which, and each one's health, in one body. */
  egress: {
    root: () => ["egress-proxies"] as const,
    overview: () => ["egress-proxies"] as const,
  },

  tasks: {
    root: () => ["tasks"] as const,
    list: () => ["tasks", "list"] as const,
  },

  audit: {
    root: () => ["audit"] as const,
    list: (query: AuditQuery) =>
      [
        "audit",
        "list",
        query.limit,
        query.kind ?? null,
        query.subjectId ?? null,
        query.actor ?? null,
      ] as const,
  },
} as const
