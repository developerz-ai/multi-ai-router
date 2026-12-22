import { type ModelTable, rates, tiered } from "../rates"

/**
 * OpenAI's published per-Mtok prices, **standard service tier**.
 *
 * Provenance: developers.openai.com/api/docs/pricing (the "Text API" tables) plus the per-model
 * pages for the long-context rule, read 2026-11-03; every row the page still lists was checked
 * again 2026-12-22. Blast radius: the metered total for `openai-api` accounts and the notional
 * total for ChatGPT/Codex subscriptions, which are valued against this same table.
 *
 * Three deliberate omissions, each because the published number is not the one a `UsageRecord` can
 * be priced against:
 *
 * - **Batch and flex tiers** (50% off, and priced separately) — the router never sends a request to
 *   either, so the standard column is the one that describes what actually happened.
 * - **The regional-processing uplift** (+10% on data-residency endpoints for models released from
 *   2026-03-05) — a property of the account's endpoint rather than of the model. An operator on one
 *   of those endpoints corrects it with a price override, which is exactly what overrides are for.
 * - **Models the page prices as "—"** (`gpt-5.6-cyber` at the long-context tier, the
 *   deep-research / computer-use pair, whose standard-tier figures the page does not render) —
 *   absent here, so they price as unknown.
 *
 * Models with no published cached-input price do not offer prompt caching at all: the `pro` line,
 * `o1-pro`, `o3-pro`. `rates()` bills their cached tokens at the full input rate, which costs
 * nothing in practice because the count behind it is always zero.
 *
 * The **fast** and **ultrafast** tiers are omitted for the same reason the batch tier is: they are
 * a per-request choice (`service_tier`) the client makes and nothing in a response repeats. OpenAI
 * renamed priority processing to fast mode on 2026-07-30; the standard tier is what the router's
 * requests actually bill at.
 */

/** The prompt size at which the current flagship families switch to their long-context rate. */
const LONG_CONTEXT_FROM = 272_000

/**
 * GPT-5.6 Sol — the current default flagship, and the first family to publish a **cache write**
 * price of its own rather than folding writes into ordinary input. `gpt-5.6` is its alias.
 *
 * $5 / $30 standard, read 2026-12-22 from developers.openai.com/api/docs/pricing and the model's own
 * page (/api/docs/models/gpt-5.6-sol); the $4 / $20 promotion ended November 30, 2026. The
 * long-context card doubles the input and 1.5x's the output, per the model page.
 */
const GPT_5_6_SOL = tiered(
  rates(5, 30, { read: 0.5, write: 6.25 }),
  LONG_CONTEXT_FROM,
  rates(10, 45, { read: 1, write: 12.5 }),
)

/**
 * The two `pro` models of the 5.4/5.5 generation, which share one card. The long-context half was
 * read 2026-12-22 from the pricing page's "Long context" columns.
 */
const GPT_5_PRO_TIER = tiered(rates(30, 180), LONG_CONTEXT_FROM, rates(60, 270))

export const OPENAI_MODELS: ModelTable = {
  "gpt-5.6-sol": GPT_5_6_SOL,
  "gpt-5.6": GPT_5_6_SOL,
  "gpt-5.6-terra": tiered(
    rates(2, 12, { read: 0.2, write: 2.5 }),
    LONG_CONTEXT_FROM,
    rates(4, 18, { read: 0.4, write: 5 }),
  ),
  "gpt-5.6-luna": tiered(
    rates(0.2, 1.2, { read: 0.02, write: 0.25 }),
    LONG_CONTEXT_FROM,
    rates(0.4, 1.8, { read: 0.04, write: 0.5 }),
  ),

  /**
   * GPT-6 family — read 2026-11-03 from the pricing page's Text API tables:
   * https://developers.openai.com/api/docs/pricing
   * Recorded rates below are USD per 1M input / output / cached-read / cache-write tokens.
   * Router semantics, not a verbatim source quotation: total prompt tokens = tokensIn +
   * cacheReadTokens + cacheWriteTokens; at >=272_000, the long-context card replaces the
   * whole standard card. LONG_CONTEXT_FROM is shared with the GPT-5.6 rows.
   */
  "gpt-6-luna": tiered(
    rates(0.1, 0.5, { read: 0.01, write: 0.125 }),
    LONG_CONTEXT_FROM,
    rates(0.2, 0.75, { read: 0.02, write: 0.25 }),
  ),
  "gpt-6-sol": tiered(
    rates(2, 10, { read: 0.2, write: 2.5 }),
    LONG_CONTEXT_FROM,
    rates(4, 15, { read: 0.4, write: 5 }),
  ),
  "gpt-6.1-sol": tiered(
    rates(2, 10, { read: 0.1, write: 2.5 }),
    LONG_CONTEXT_FROM,
    rates(4, 15, { read: 0.2, write: 5 }),
  ),
  /**
   * GPT-6.2 Sol and GPT-6.1 Terra — read 2026-11-24 from the same Text API table, standard tier.
   * Both were being served (Codex subscriptions) and priced as unknown for want of a row.
   */
  "gpt-6.2-sol": tiered(
    rates(2, 10, { read: 0.1, write: 2.5 }),
    LONG_CONTEXT_FROM,
    rates(4, 15, { read: 0.2, write: 5 }),
  ),
  "gpt-6.1-terra": tiered(
    rates(1, 5, { read: 0.05, write: 1.25 }),
    LONG_CONTEXT_FROM,
    rates(2, 7.5, { read: 0.1, write: 2.5 }),
  ),
  "gpt-6-astra": tiered(
    rates(10, 50, { read: 1, write: 12.5 }),
    LONG_CONTEXT_FROM,
    rates(20, 75, { read: 2, write: 25 }),
  ),

  "gpt-5.5": tiered(rates(5, 30, { read: 0.5 }), LONG_CONTEXT_FROM, rates(10, 45, { read: 1 })),
  "gpt-5.5-pro": GPT_5_PRO_TIER,
  "gpt-5.4": tiered(
    rates(2.5, 15, { read: 0.25 }),
    LONG_CONTEXT_FROM,
    rates(5, 22.5, { read: 0.5 }),
  ),
  "gpt-5.4-pro": GPT_5_PRO_TIER,
  /** The mini and nano tiers publish no long-context rate: one price, whatever the prompt. */
  "gpt-5.4-mini": rates(0.75, 4.5, { read: 0.075 }),
  "gpt-5.4-nano": rates(0.2, 1.25, { read: 0.02 }),
  /** The Codex specialization of 5.3, priced as its own line. */
  "gpt-5.3-codex": rates(1.75, 14, { read: 0.175 }),

  "gpt-5.2": rates(1.75, 14, { read: 0.175 }),
  "gpt-5.2-pro": rates(21, 168),
  "gpt-5.1": rates(1.25, 10, { read: 0.125 }),
  "gpt-5": rates(1.25, 10, { read: 0.125 }),
  "gpt-5-mini": rates(0.25, 2, { read: 0.025 }),
  "gpt-5-nano": rates(0.05, 0.4, { read: 0.005 }),
  "gpt-5-pro": rates(15, 120),
  /** The model behind ChatGPT itself, which the API prices as its own line. */
  "chat-latest": rates(5, 30, { read: 0.5 }),

  "gpt-4.1": rates(2, 8, { read: 0.5 }),
  "gpt-4.1-mini": rates(0.4, 1.6, { read: 0.1 }),
  "gpt-4.1-nano": rates(0.1, 0.4, { read: 0.025 }),
  "gpt-4o": rates(2.5, 10, { read: 1.25 }),
  /**
   * The one dated snapshot OpenAI prices apart from its family. Named in full because the
   * date-stripping fallback would otherwise price it at the current `gpt-4o` rate, half what it
   * bills; the exact name is tried first, so this row wins.
   */
  "gpt-4o-2024-05-13": rates(5, 15),
  "gpt-4o-mini": rates(0.15, 0.6, { read: 0.075 }),

  o3: rates(2, 8, { read: 0.5 }),
  "o3-pro": rates(20, 80),
  "o3-mini": rates(1.1, 4.4, { read: 0.55 }),
  "o4-mini": rates(1.1, 4.4, { read: 0.275 }),
  o1: rates(15, 60, { read: 7.5 }),
  "o1-pro": rates(150, 600),
  "o1-mini": rates(1.1, 4.4, { read: 0.55 }),
}
