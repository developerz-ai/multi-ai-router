import type { OpenRouterModelPriceInput } from "@multi-ai-router/db"
import { z } from "zod"
import { VARIABLE_PRICE } from "./over-ceiling"

/**
 * OpenRouter's public model list, as far as the billing rule reads it. Provenance:
 * openrouter.ai/docs/api-reference/list-available-models (read 2026-12-11) — `data[].id` and
 * `data[].pricing.prompt` / `.completion`, **USD per token as decimal strings**; `"-1"` marks a
 * variable price (`openrouter/auto`). `pricing.overrides[]` holds the prices that replace those two for
 * a long prompt (`min_prompt_tokens`) or at some hours (`utc_start`), read 2026-12-26, when all 491
 * entries stated both prices and nine of them `"-1"`. Blast radius: the known prices only. A price this
 * cannot read leaves its model out, unknown like an unlisted one, and `max_price` on the wire decides:
 * read as `"-1"` instead, one renamed field would refuse every model there is.
 */
const Price = z.object({ prompt: z.unknown().optional(), completion: z.unknown().optional() })
const Entry = z.object({
  id: z.string().min(1),
  pricing: Price.extend({ overrides: z.array(Price.catch({})).optional().catch(undefined) })
    .optional()
    .catch(undefined),
})
const Listing = z.object({ data: z.array(z.unknown()) })

export interface OpenRouterPriceRead {
  /** Each price the dearest the model can charge; both `VARIABLE_PRICE` for a variable one. */
  readonly rows: OpenRouterModelPriceInput[]
  /** The models listed with a price nobody here can read. */
  readonly unreadable: readonly string[]
}

/** The listing's prices per million tokens, or `null` when the body is not a listing at all. */
export function parseOpenRouterPrices(body: unknown): OpenRouterPriceRead | null {
  const listing = Listing.safeParse(body)
  if (!listing.success) return null
  const rows = new Map<string, OpenRouterModelPriceInput>()
  const unreadable: string[] = []
  for (const raw of listing.data.data) {
    const entry = Entry.safeParse(raw)
    if (!entry.success) continue
    const { id, pricing } = entry.data
    if (isVariable(pricing?.prompt) || isVariable(pricing?.completion)) {
      rows.set(id, {
        modelId: id,
        promptPerMtok: VARIABLE_PRICE,
        completionPerMtok: VARIABLE_PRICE,
      })
      continue
    }
    const promptPerMtok = dearest(pricing, "prompt")
    const completionPerMtok = dearest(pricing, "completion")
    if (promptPerMtok === null || completionPerMtok === null) unreadable.push(id)
    else rows.set(id, { modelId: id, promptPerMtok, completionPerMtok })
  }
  return { rows: [...rows.values()], unreadable }
}

/** {@link VARIABLE_PRICE} as the listing spells it, `"-1"`, and nothing else. */
function isVariable(price: unknown): boolean {
  return (
    (typeof price === "string" || typeof price === "number") && Number(price) === VARIABLE_PRICE
  )
}

/** `null` when the model's own price is unreadable; an override nobody can read changes nothing. */
function dearest(
  pricing: z.infer<typeof Entry>["pricing"],
  half: "prompt" | "completion",
): number | null {
  let price = perMillion(pricing?.[half])
  if (price === null) return null
  for (const other of pricing?.overrides ?? [])
    price = Math.max(price, perMillion(other[half]) ?? 0)
  return price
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
