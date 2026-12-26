import { readJsonCapped } from "../models/capped-json"
import { hasNoFixedPrice } from "./over-ceiling"
import { type OpenRouterPriceRead, parseOpenRouterPrices } from "./parse"

/**
 * Provenance: openrouter.ai/docs/api-reference/list-available-models (read 2026-12-11) — public, no
 * key: the router sends no credential, so none can leak through this read. Blast radius: the
 * billing rule's known prices only; `max_price` on the wire does not depend on it.
 */
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models"

export interface OpenRouterPriceFetchDeps {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  /** `UPSTREAM_TIMEOUT_MS`: the read gives up past it. */
  readonly timeoutMs: number
  /** `MODEL_LISTING_MAX_BYTES`: the listing is about 1 MB. */
  readonly maxResponseBytes: number
}

/**
 * OpenRouter's current prices. Throws, naming what failed, on any answer that does not price at least
 * one model: the caller keeps the last prices rather than install a list that knows none.
 */
export async function fetchOpenRouterPrices(
  deps: OpenRouterPriceFetchDeps,
  signal: AbortSignal,
): Promise<OpenRouterPriceRead> {
  const response = await deps.fetch(OPENROUTER_MODELS_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs)]),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`OpenRouter's model listing answered ${response.status}`)
  }
  const body = await readJsonCapped(response, deps.maxResponseBytes)
  if (!body.ok) throw new Error(`OpenRouter's model listing is ${body.reason}`)
  const read = parseOpenRouterPrices(body.value)
  if (read === null) throw new Error("OpenRouter's model listing is not a list of models")
  if (read.rows.every(hasNoFixedPrice))
    throw new Error(
      `OpenRouter's model listing priced no model (${read.unreadable.length} with a price that cannot be read)`,
    )
  return read
}
