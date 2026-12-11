import { describeError } from "@multi-ai-router/core"
import type { OpenRouterModelPriceInput, OpenRouterModelPriceRepository } from "@multi-ai-router/db"
import type { ScheduledTask } from "../types"

/**
 * Keeps OpenRouter's public price list current for the per-router-key price ceiling's pre-check
 * (`OPENROUTER_MAX_PRICE_*`): one free, unauthenticated GET per tick, the whole list replaced in one
 * transaction, which every replica's warm price store then reads.
 *
 * **Bounded, idempotent, resumable**: one request and one write per run; a second run writes the
 * same list. **A failed read changes nothing**: the last list stays, the run is recorded `failed`
 * with why, and requests never wait on it — a price unknown or gone stale is simply not
 * pre-checked, and `provider.max_price` on the wire still holds the ceiling. Built only when a
 * ceiling is configured: with nothing to pre-check there is nothing to read.
 */
export interface OpenRouterPriceRefreshPorts {
  /** One read of OpenRouter's listing (`services/openrouter-prices/fetch.ts`). Throws on failure. */
  readonly fetchPrices: (signal: AbortSignal) => Promise<OpenRouterModelPriceInput[]>
  readonly prices: Pick<OpenRouterModelPriceRepository, "replaceAll">
  /** `OPENROUTER_PRICE_REFRESH_HOURS`, in milliseconds. The runner jitters it. */
  readonly intervalMs: number
}

export function createOpenRouterPriceRefreshTasks(
  ports: OpenRouterPriceRefreshPorts | undefined,
): readonly ScheduledTask[] {
  return ports === undefined ? [] : [createOpenRouterPriceRefreshTask(ports)]
}

export function createOpenRouterPriceRefreshTask(
  ports: OpenRouterPriceRefreshPorts,
): ScheduledTask {
  return {
    name: "openrouter_price_refresh",
    intervalMs: ports.intervalMs,
    // A fresh deployment has no list until the first read, and a twelve-hour wait for it is a
    // ceiling enforced only upstream for half a day. A task with a persisted run resumes from it.
    startupDelayMs: 0,
    run: async ({ now, logger, signal }) => {
      try {
        const rows = await ports.fetchPrices(signal)
        const written = await ports.prices.replaceAll(rows, now)
        logger.info("openrouter prices refreshed", { models: written })
        return { outcome: "success", itemsProcessed: written }
      } catch (error) {
        const reason = describeError(error, Number.POSITIVE_INFINITY)
        logger.warn("openrouter price refresh failed; the last prices are kept", { reason })
        return { outcome: "failed", itemsProcessed: 0, error: reason }
      }
    },
  }
}
