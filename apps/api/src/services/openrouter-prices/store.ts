import type { OpenRouterModelPriceRow } from "@multi-ai-router/db"
import { createSnapshotRefresh } from "../snapshots/refresh"
import { createJitteredRefreshTimer } from "../snapshots/timer"
import { hasNoFixedPrice, type ModelPrice } from "./over-ceiling"

/**
 * OpenRouter's listed prices, held warm for the billing rule. `priceOf` is synchronous
 * and reads only memory: it runs while a request is being planned (non-negotiable 8).
 *
 * Refreshed like the warm model catalog: awaited at boot, then on a jittered timer, so a read the
 * `openrouter_price_refresh` task made on another replica lands here without a broker. A failed
 * reload keeps the previous snapshot and goes to `onRefreshError`.
 *
 * **Stale is unknown.** A price read longer ago than `maxAgeMs` is not answered: OpenRouter may have
 * cut it since, and refusing a model on a price it no longer charges would refuse a request it
 * serves. With no answer the request goes upstream under `max_price`, which OpenRouter enforces.
 * That a model has no fixed price is no such figure, and does not go stale.
 */
export interface OpenRouterPriceStore {
  /** The model's listed price, or `null` when unlisted, never read, or read too long ago. */
  priceOf(modelId: string): ModelPrice | null
  refresh(): Promise<void>
  start(): void
  stop(): void
}

export interface OpenRouterPriceStoreDeps {
  readonly load: () => Promise<readonly OpenRouterModelPriceRow[]>
  /** How often the table is re-read: the catalog's staleness bound. */
  readonly refreshIntervalMs: number
  /** Past this age a price is not answered. Twice the refresh task's interval. */
  readonly maxAgeMs: number
  readonly now?: () => Date
  readonly jitter?: (intervalMs: number) => number
  readonly onRefreshError?: (error: unknown) => void
}

interface Snapshot {
  readonly prices: ReadonlyMap<string, ModelPrice>
  /** The oldest row's read: one read writes the whole table, so this is that read. */
  readonly fetchedAt: number
}

export function createOpenRouterPriceStore(deps: OpenRouterPriceStoreDeps): OpenRouterPriceStore {
  const now = deps.now ?? (() => new Date())
  let snapshot: Snapshot | null = null
  const { refresh } = createSnapshotRefresh(deps.load, (rows) => {
    snapshot = rows.length === 0 ? null : index(rows)
  })
  const timer = createJitteredRefreshTimer({
    intervalMs: deps.refreshIntervalMs,
    refresh,
    ...(deps.onRefreshError === undefined ? {} : { onError: deps.onRefreshError }),
    ...(deps.jitter === undefined ? {} : { jitter: deps.jitter }),
  })
  return {
    priceOf: (modelId) => {
      const price = snapshot?.prices.get(modelId)
      if (snapshot === null || price === undefined) return null
      const stale = now().getTime() - snapshot.fetchedAt > deps.maxAgeMs
      return stale && !hasNoFixedPrice(price) ? null : price
    },
    refresh,
    start: timer.start,
    stop: timer.stop,
  }
}

function index(rows: readonly OpenRouterModelPriceRow[]): Snapshot {
  const prices = new Map<string, ModelPrice>()
  let fetchedAt = Number.POSITIVE_INFINITY
  for (const { modelId, promptPerMtok, completionPerMtok, ...row } of rows) {
    fetchedAt = Math.min(fetchedAt, row.fetchedAt.getTime())
    // Unknown, as if unlisted: this release writes no NULL, and an older one did for a price it could
    // not read (`VARIABLE_PRICE`). The next refresh replaces the row.
    if (promptPerMtok === null || completionPerMtok === null) continue
    prices.set(modelId, { promptPerMtok, completionPerMtok })
  }
  return { prices, fetchedAt }
}
