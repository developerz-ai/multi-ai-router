import { numeric, pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * OpenRouter's public per-model prices, as `openrouter_price_refresh` last read them from
 * `GET https://openrouter.ai/api/v1/models`. Read only by the billing rule
 * (`OPENROUTER_MAX_PRICE_*`, `SUBSCRIPTION_ONLY_MODELS`): no OpenRouter account is called for a model
 * listed above the ceiling. A description of a vendor's price list, never a price the router bills by
 * (that is `price_overrides` and OpenRouter's own reported cost).
 *
 * A table, not only memory: the refresh runs on one replica under its advisory lock, and every
 * replica's warm copy is read from here — the same way an hourly sweep reaches the warm model
 * catalog — so a restart also has the last prices before its next fetch.
 *
 * Replaced wholesale on each successful read: a model OpenRouter stops listing has to leave. `-1` in
 * both prices is OpenRouter's own mark for a variable one: the model has no fixed price. A model whose
 * price cannot be read has no row. NULL is no longer written: releases before the mark did, for either
 * of those two, so a NULL read back is an unknown price.
 */
const PER_MTOK = { precision: 18, scale: 9, mode: "number" } as const

export const openrouterModelPrices = pgTable("openrouter_model_prices", {
  /** OpenRouter's id, exactly as listed (`anthropic/claude-opus-5.5`). */
  modelId: text("model_id").primaryKey(),
  /** USD per million prompt tokens, the unit `provider.max_price` is stated in. */
  promptPerMtok: numeric("prompt_per_mtok", PER_MTOK),
  completionPerMtok: numeric("completion_per_mtok", PER_MTOK),
  /** When the read that wrote this row ran; every row of one read shares it. */
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
})

export type OpenRouterModelPriceRow = typeof openrouterModelPrices.$inferSelect
