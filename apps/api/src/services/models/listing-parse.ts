import type { ModelReasoning } from "@multi-ai-router/core"
import { z } from "zod"
import type { UpstreamModelEntry } from "./listing"

/**
 * The stock model-listing parse (`{data: [{id, …}]}`), apart from the asking in `listing.ts`: what
 * each vendor calls a model's size and thinking modes, and how a listing is deduplicated.
 */

/**
 * A positive integer, or null. Everything else — a string, a float, zero, a negative — is read as
 * "this provider did not state a size", because a context window of zero is not a window and a
 * silently coerced `"128000"` would be indistinguishable from a number the provider actually sent.
 */
const size = z
  .unknown()
  .transform((value) =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null,
  )

/**
 * The union of every spelling a provider listing uses for these two numbers, all optional.
 *
 * Provenance, one field at a time, so a reader can tell which vendor each exists for:
 * `context_length` is OpenRouter's and Together's, `context_window` is Groq's, `max_context_length`
 * is Mistral's, `max_model_len` is vLLM's `ModelCard`, `max_input_tokens`/`max_tokens` are
 * Anthropic's `ModelInfo` pair, and `inputTokenLimit`/`outputTokenLimit` are Google's native
 * camelCase pair (its OpenAI-compatible `/models`, which the `gemini` driver reads, states neither).
 * `top_provider` is OpenRouter's per-endpoint block, which is the more specific of its two answers.
 *
 * A loose object throughout: a provider adding a field must never fail the listing, and an entry
 * that is malformed in a way this cannot read still yields its id.
 */
/** One `CapabilitySupport` (`{supported: boolean}`); anything else is "not stated". */
const support = z
  .looseObject({ supported: z.boolean() })
  .nullish()
  .catch(undefined)
  .transform((value) => value?.supported)

/**
 * Anthropic's `ModelInfo.capabilities`, the two blocks that describe thinking.
 *
 * Provenance: @anthropic-ai/sdk 0.131.0, `resources/models.d.ts` — `ModelCapabilities.thinking`
 * (`ThinkingCapability {supported, types: {adaptive, enabled}}`) and `ModelCapabilities.effort`
 * (`EffortCapability {supported, low, medium, high, xhigh: … | null, max}`, each level a
 * `CapabilitySupport`). `capabilities` itself is `ModelCapabilities | null`. It lives here rather
 * than on the `anthropic-api` driver for the same reason `max_input_tokens` does: it is the
 * Anthropic dialect's own listing shape, read by the stock parser for every Anthropic-shaped host
 * (an `anthropic-compatible` proxy in front of Anthropic answers with the same `ModelInfo`), and a
 * driver listing would drop the `has_more` truncation signal the stock read carries.
 *
 * Blast radius: the `reasoning` on `anthropic-api` (and Anthropic-shaped) catalog rows, published on
 * `/v1/models` and `/v1/catalog`. Information only — nothing routes or validates on it. A reshaped
 * block costs the reasoning fact, never the row, its sizes, or the listing.
 */
const anthropicCapabilities = z
  .looseObject({
    thinking: z.looseObject({ supported: z.boolean() }).optional().catch(undefined),
    effort: z
      .looseObject({
        supported: z.boolean(),
        low: support,
        medium: support,
        high: support,
        xhigh: support,
        max: support,
      })
      .optional()
      .catch(undefined),
  })
  .nullish()
  .catch(undefined)

/**
 * OpenRouter's `reasoning` block on a model row. Provenance: `GET https://openrouter.ai/api/v1/models`,
 * read 2026-12-14 — `{mandatory, default_enabled, supported_efforts?, default_effort?}`, e.g.
 * `deepseek/deepseek-v4.1-flash-1017`: `["max","high","low","none"]`, default `high`. `none` is its
 * word for thinking switched off, so it is the `toggle`, not a level. A host that spells `reasoning`
 * otherwise (a bare boolean) is "not stated". Blast radius as `anthropicCapabilities`.
 */
const openRouterReasoning = z
  .looseObject({
    supported_efforts: z.array(z.string().min(1)),
    default_effort: z.string().min(1).nullish().catch(undefined),
  })
  .nullish()
  .catch(undefined)

/**
 * The same facts as two flat fields on the row, `reasoning_efforts` and `reasoning_default`.
 * Provenance: `GET https://api.refuseless.com/v1/models`, read 2026-12-30, e.g.
 * `deepseek-v4.1-flash-1214`: `["off","low","medium","high","xhigh","max"]`, default `low`. Its word
 * for no thinking is `off`. Blast radius as `anthropicCapabilities`.
 */
const flatEfforts = z.array(z.string().min(1)).nullish().catch(undefined)
const flatDefault = z.string().min(1).nullish().catch(undefined)

/** Anthropic's effort levels, in its own ascending order (the `EffortCapability` keys). */
const ANTHROPIC_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const

/** Epoch seconds out of a date-time, or null: an unreadable date costs that fact alone. */
const publishedAt = z.unknown().transform((value) => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN
  return at > 0 ? Math.floor(at / 1_000) : null
})

const entrySchema = z.looseObject({
  id: z.unknown().optional(),
  /** OpenAI's field, epoch seconds: when the model was published; on OpenRouter, listed there. */
  created: size.optional(),
  /** Anthropic's (`ModelInfo.created_at`, @anthropic-ai/sdk 0.131.0): the same day, RFC 3339. */
  created_at: publishedAt.optional(),
  context_length: size.optional(),
  context_window: size.optional(),
  max_context_length: size.optional(),
  max_model_len: size.optional(),
  max_input_tokens: size.optional(),
  inputTokenLimit: size.optional(),
  max_completion_tokens: size.optional(),
  max_output_tokens: size.optional(),
  outputTokenLimit: size.optional(),
  max_tokens: size.optional(),
  top_provider: z
    .looseObject({
      context_length: size.optional(),
      max_completion_tokens: size.optional(),
    })
    .nullish(),
  capabilities: anthropicCapabilities,
  reasoning: openRouterReasoning,
  reasoning_efforts: flatEfforts,
  reasoning_default: flatDefault,
})

export const listingSchema = z.object({
  data: z.array(entrySchema),
  /** Anthropic only. True means the page cap below cut the answer short. */
  has_more: z.boolean().optional(),
})

type ParsedEntry = z.infer<typeof entrySchema>

export function toEntry(entry: ParsedEntry): UpstreamModelEntry {
  const listedAt = entry.created ?? entry.created_at
  return {
    id: typeof entry.id === "string" ? entry.id.trim() : "",
    // Most specific first. OpenRouter states both a model-wide `context_length` and a per-endpoint
    // `top_provider.context_length`, and the endpoint block is the one describing what an account
    // pointed at it would actually get.
    contextTokens:
      entry.top_provider?.context_length ??
      entry.context_length ??
      entry.context_window ??
      entry.max_context_length ??
      entry.max_model_len ??
      entry.max_input_tokens ??
      entry.inputTokenLimit ??
      null,
    maxOutputTokens:
      entry.top_provider?.max_completion_tokens ??
      entry.max_completion_tokens ??
      entry.max_output_tokens ??
      entry.outputTokenLimit ??
      // Last: Anthropic's spelling of the output ceiling, and the most generic-sounding name here.
      entry.max_tokens ??
      null,
    ...(listedAt == null ? {} : { listedAt }),
    ...levelsOf(entry.reasoning_efforts, entry.reasoning_default),
    ...levelsOf(entry.reasoning?.supported_efforts, entry.reasoning?.default_effort),
    ...reasoningOf(entry.capabilities),
  }
}

/**
 * `capabilities.thinking.supported` is the fact; the levels `capabilities.effort` marks supported
 * ride beside it. Thinking unreadable or absent is "nobody said": no `reasoning` at all. A stated
 * `supported: false` is published as stated. `toggle` stays absent — the listing never says whether
 * thinking can be switched off.
 */
function reasoningOf(
  capabilities: ParsedEntry["capabilities"],
): Pick<UpstreamModelEntry, "reasoning"> {
  const thinking = capabilities?.thinking
  if (thinking === undefined) return {}
  if (!thinking.supported) return { reasoning: { supported: false } }
  const effortBlock = capabilities?.effort
  const effort =
    effortBlock?.supported === true
      ? ANTHROPIC_EFFORT_LEVELS.filter((level) => effortBlock[level] === true)
      : []
  const reasoning: ModelReasoning =
    effort.length === 0 ? { supported: true } : { supported: true, effort }
  return { reasoning }
}

/** A list of levels and the preset one. The word for no thinking at all is the `toggle`, not a level. */
function levelsOf(
  levels: readonly string[] | null | undefined,
  preset: string | null | undefined,
): Pick<UpstreamModelEntry, "reasoning"> {
  if (levels === null || levels === undefined) return {}
  const effort = levels.filter((level) => !OFF.has(level))
  return {
    reasoning: {
      supported: true,
      ...(effort.length < levels.length ? { toggle: true } : {}),
      ...(effort.length === 0 ? {} : { effort }),
      ...(preset === null || preset === undefined || OFF.has(preset) ? {} : { default: preset }),
    },
  }
}

/** The levels that mean no thinking at all: OpenRouter's word, and Refuseless's. */
const OFF: ReadonlySet<string> = new Set(["none", "off"])

/**
 * Deduplicated by id and sorted. An entry with no usable id is dropped rather than failing the
 * whole listing over one malformed row; the first entry for an id wins, because a provider that
 * lists a model twice has already said what it means the first time.
 */
export function dedupe(entries: readonly UpstreamModelEntry[]): readonly UpstreamModelEntry[] {
  const byId = new Map<string, UpstreamModelEntry>()
  for (const entry of entries) {
    if (entry.id.length === 0 || byId.has(entry.id)) continue
    byId.set(entry.id, entry)
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id))
}
