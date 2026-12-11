import type { OpenRouterModelPriceInput } from "@multi-ai-router/db"
import { z } from "zod"

/**
 * OpenRouter's public model list, as far as the price ceiling reads it. Provenance:
 * openrouter.ai/docs/api-reference/list-available-models (read 2026-12-11) — `data[].id` and
 * `data[].pricing.prompt` / `.completion`, **USD per token as decimal strings**; `"-1"` marks a
 * variable price (`openrouter/auto`). Blast radius: the pre-check only; an entry this cannot read is
 * dropped, and a dropped model is never pre-checked, so `max_price` on the wire still decides.
 */
const Entry = z.object({
  id: z.string().min(1),
  pricing: z
    .object({ prompt: z.unknown().optional(), completion: z.unknown().optional() })
    .optional(),
})
const Listing = z.object({ data: z.array(z.unknown()) })

/** The listing's prices per million tokens, or `null` when the body is not a listing at all. */
export function parseOpenRouterPrices(body: unknown): OpenRouterModelPriceInput[] | null {
  const listing = Listing.safeParse(body)
  if (!listing.success) return null
  const rows = new Map<string, OpenRouterModelPriceInput>()
  for (const raw of listing.data.data) {
    const entry = Entry.safeParse(raw)
    if (!entry.success) continue
    rows.set(entry.data.id, {
      modelId: entry.data.id,
      promptPerMtok: perMillion(entry.data.pricing?.prompt),
      completionPerMtok: perMillion(entry.data.pricing?.completion),
    })
  }
  return [...rows.values()]
}

/**
 * A per-token decimal string as USD per million tokens; `null` for a variable (negative), absent or
 * unreadable price. Rounded to the column's nine decimals so `0.000001` is exactly `1`, not
 * `0.9999999999999999`: a model priced at the ceiling is not above it.
 */
export function perMillion(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : value
  if (typeof text !== "string" || !/^\d+(\.\d+)?(e-?\d+)?$/i.test(text.trim())) return null
  const perToken = Number(text)
  if (!Number.isFinite(perToken) || perToken < 0) return null
  return Math.round(perToken * 1e15) / 1e9
}
