import { describeError } from "@multi-ai-router/core"
import type { OpenRouterModelPriceRepository } from "@multi-ai-router/db"
import type { OpenRouterPriceRead } from "../../services/openrouter-prices"
import type { ScheduledTask } from "../types"

/**
 * Keeps OpenRouter's public price list current for the billing rule
 * (`services/dataplane/billing-rule.ts`): one free, unauthenticated GET per tick, the whole list
 * replaced in one transaction, which every replica's warm price store then reads.
 *
 * **Bounded, idempotent, resumable**: one request and one write per run; a second run writes the
 * same list. **A failed read changes nothing**: the last list stays, the run is recorded `failed`
 * with why, and requests never wait on it — a price unknown or gone stale is simply not
 * judged here, and `provider.max_price` on the wire still holds the ceiling. So is one model's price
 * that cannot be read, in a list that is otherwise good: a warning names those models once, and again
 * when they are others. Built only when a rule is configured: with none, nothing reads the list.
 */
export interface OpenRouterPriceRefreshPorts {
  /** One read of OpenRouter's listing (`services/openrouter-prices/fetch.ts`). Throws on failure. */
  readonly fetchPrices: (signal: AbortSignal) => Promise<OpenRouterPriceRead>
  readonly prices: Pick<OpenRouterModelPriceRepository, "replaceAll">
  /** `OPENROUTER_PRICE_REFRESH_HOURS`, in milliseconds. The runner jitters it. */
  readonly intervalMs: number
}

/** Models one warning names; it counts them all. */
const SAID_MODELS = 5

export function createOpenRouterPriceRefreshTasks(
  ports: OpenRouterPriceRefreshPorts | undefined,
): readonly ScheduledTask[] {
  return ports === undefined ? [] : [createOpenRouterPriceRefreshTask(ports)]
}

export function createOpenRouterPriceRefreshTask(
  ports: OpenRouterPriceRefreshPorts,
): ScheduledTask {
  let said = ""
  return {
    name: "openrouter_price_refresh",
    intervalMs: ports.intervalMs,
    // A fresh deployment has no list until the first read, and a twelve-hour wait for it is a
    // ceiling enforced only upstream for half a day. A task with a persisted run resumes from it.
    startupDelayMs: 0,
    run: async ({ now, logger, signal }) => {
      try {
        const { rows, unreadable } = await ports.fetchPrices(signal)
        const written = await ports.prices.replaceAll(rows, now)
        logger.info("openrouter prices refreshed", { models: written })
        const these = unreadable.join(" ")
        if (these !== said && unreadable.length > 0)
          logger.warn("openrouter prices unreadable; these models are judged by max_price alone", {
            models: unreadable.length,
            first: unreadable.slice(0, SAID_MODELS).join(", "),
          })
        said = these
        return { outcome: "success", itemsProcessed: written }
      } catch (error) {
        const reason = describeError(error, Number.POSITIVE_INFINITY)
        logger.warn("openrouter price refresh failed; the last prices are kept", { reason })
        return { outcome: "failed", itemsProcessed: 0, error: reason }
      }
    },
  }
}
