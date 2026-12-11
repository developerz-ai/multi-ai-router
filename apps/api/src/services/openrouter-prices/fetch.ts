import type { OpenRouterModelPriceInput } from "@multi-ai-router/db"
import { readJsonCapped } from "../models/capped-json"
import { parseOpenRouterPrices } from "./parse"

/**
 * Provenance: openrouter.ai/docs/api-reference/list-available-models (read 2026-12-11) — public, no
 * key: the router sends no credential, so none can leak through this read. Blast radius: the price
 * ceiling's pre-check only; `max_price` on the wire does not depend on it.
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
 * OpenRouter's current prices. Throws, naming what failed, on any answer that is not a readable
 * listing of at least one model: the caller keeps the last prices rather than install an empty set.
 */
export async function fetchOpenRouterPrices(
  deps: OpenRouterPriceFetchDeps,
  signal: AbortSignal,
): Promise<OpenRouterModelPriceInput[]> {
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
  const rows = parseOpenRouterPrices(body.value)
  if (rows === null || rows.length === 0)
    throw new Error("OpenRouter's model listing named no model")
  return rows
}
