import { z } from "zod"
import { outputOutsideCompletion } from "../../usage/response-usage"

/**
 * Token counts across every dialect seam.
 *
 * Two dialects disagree about what "prompt" means, and the disagreement is the whole module:
 *
 * - Anthropic's `input_tokens` is the **uncached remainder**. Total prompt size is
 *   `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
 * - OpenAI's `prompt_tokens` is the **whole prompt**, with `prompt_tokens_details.cached_tokens` a
 *   subset of it.
 *
 * So the crossing is not a rename. Toward openai-chat the three input fields are summed, or a
 * cache-heavy request reports a handful of tokens and every client-side cost estimate built on it
 * is wrong by the cache-hit ratio — the better the caching, the worse the error
 * (`docs/idea/06-protocol-translation.md#usage-and-token-fields`). Toward anthropic the cached
 * count is subtracted back out, for the same reason in reverse. `services/usage/tokens.ts` reads
 * the same rule off the wire for the `UsageRecord`, which stores the **upstream's own** numbers and
 * is unaffected by anything here.
 *
 * **A missing field is null, never zero.** Zero is a measurement — "the upstream counted, and the
 * answer was none" — and reporting it for a field the upstream never sent invents data. Every
 * count is therefore `number | null` end to end.
 *
 * `openai-responses` is on the **openai-chat side of that argument**, not the Anthropic one: its
 * `input_tokens` is the whole prompt and `input_tokens_details.cached_tokens` a subset of it, so the
 * crossing between the two OpenAI dialects is a rename and nothing more. That is why the Responses
 * conversions here go through the openai-chat shape rather than restating the Anthropic arithmetic —
 * one table read twice cannot drift out of agreement with itself.
 *
 * Nothing here throws. Usage arrives on a response, and by then bytes are on the wire: a malformed
 * usage block is worth reporting as absent, never worth failing a request that already succeeded
 * (`06-protocol-translation.md#streaming-sse-event-mapping`, "Rejected: nothing at stream time").
 */

/** One bad field yields null rather than discarding the whole block — hence per-field `.catch`. */
const tokenCount = z.number().int().nonnegative().nullish().catch(null)

export const anthropicUsageSchema = z.looseObject({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cache_creation_input_tokens: tokenCount,
  cache_read_input_tokens: tokenCount,
})

export const openAiChatUsageSchema = z.looseObject({
  prompt_tokens: tokenCount,
  completion_tokens: tokenCount,
  total_tokens: tokenCount,
  /** DeepSeek states its cache hit here rather than in `prompt_tokens_details`. */
  prompt_cache_hit_tokens: tokenCount,
  /** Some of Together's models state theirs here. */
  cached_tokens: tokenCount,
  prompt_tokens_details: z
    .looseObject({ cached_tokens: tokenCount, cache_write_tokens: tokenCount })
    .nullish()
    .catch(null),
  completion_tokens_details: z.looseObject({ reasoning_tokens: tokenCount }).nullish().catch(null),
})

export const openAiResponsesUsageSchema = z.looseObject({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  total_tokens: tokenCount,
  input_tokens_details: z.looseObject({ cached_tokens: tokenCount }).nullish().catch(null),
  output_tokens_details: z.looseObject({ reasoning_tokens: tokenCount }).nullish().catch(null),
})

export interface AnthropicUsage {
  readonly input_tokens: number | null
  readonly output_tokens: number | null
  readonly cache_creation_input_tokens: number | null
  readonly cache_read_input_tokens: number | null
}

export interface OpenAiChatUsage {
  readonly prompt_tokens: number | null
  readonly completion_tokens: number | null
  readonly total_tokens: number | null
  readonly prompt_tokens_details?:
    | {
        readonly cached_tokens: number | null
        /** OpenRouter's extension: the cache write billed inside `prompt_tokens` (an Anthropic
         * model behind it). Absent from the wire when unreported. */
        readonly cache_write_tokens?: number | null | undefined
      }
    | undefined
  readonly completion_tokens_details?: { readonly reasoning_tokens: number | null } | undefined
}

export interface OpenAiResponsesUsage {
  readonly input_tokens: number | null
  readonly output_tokens: number | null
  readonly total_tokens: number | null
  readonly input_tokens_details?: { readonly cached_tokens: number | null } | undefined
  readonly output_tokens_details?: { readonly reasoning_tokens: number | null } | undefined
}

/** @returns null when the value is not a usage object at all — an absent or malformed block. */
export function parseAnthropicUsage(value: unknown): AnthropicUsage | null {
  const parsed = anthropicUsageSchema.safeParse(value)
  if (!parsed.success) return null
  return {
    input_tokens: parsed.data.input_tokens ?? null,
    output_tokens: parsed.data.output_tokens ?? null,
    cache_creation_input_tokens: parsed.data.cache_creation_input_tokens ?? null,
    cache_read_input_tokens: parsed.data.cache_read_input_tokens ?? null,
  }
}

/** @returns null when the value is not a usage object at all — an absent or malformed block. */
export function parseOpenAiChatUsage(value: unknown): OpenAiChatUsage | null {
  const parsed = openAiChatUsageSchema.safeParse(value)
  if (!parsed.success) return null

  const details = parsed.data.prompt_tokens_details
  const cached =
    details?.cached_tokens ??
    parsed.data.prompt_cache_hit_tokens ??
    parsed.data.cached_tokens ??
    null
  const written = details?.cache_write_tokens ?? null
  const reasoning = parsed.data.completion_tokens_details?.reasoning_tokens ?? null
  const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } = parsed.data
  const outside = outputOutsideCompletion(prompt, completion, total)
  return {
    prompt_tokens: prompt ?? null,
    completion_tokens: outside === 0 ? (completion ?? null) : (completion ?? 0) + outside,
    total_tokens: total ?? null,
    prompt_tokens_details: promptTokensDetails(cached, written),
    completion_tokens_details: reasoning === null ? undefined : { reasoning_tokens: reasoning },
  }
}

/** @returns null when the value is not a usage object at all — an absent or malformed block. */
export function parseOpenAiResponsesUsage(value: unknown): OpenAiResponsesUsage | null {
  const parsed = openAiResponsesUsageSchema.safeParse(value)
  if (!parsed.success) return null

  const cached = parsed.data.input_tokens_details?.cached_tokens ?? null
  const reasoning = parsed.data.output_tokens_details?.reasoning_tokens ?? null
  return {
    input_tokens: parsed.data.input_tokens ?? null,
    output_tokens: parsed.data.output_tokens ?? null,
    total_tokens: parsed.data.total_tokens ?? null,
    input_tokens_details: cached === null ? undefined : { cached_tokens: cached },
    output_tokens_details: reasoning === null ? undefined : { reasoning_tokens: reasoning },
  }
}

/**
 * openai-responses usage → openai-chat usage. A rename in both directions, and only a rename: both
 * dialects count the whole prompt in one field with the cached part as a subset of it, so no
 * arithmetic is owed here and doing any would invent a difference the two do not have.
 */
export function responsesUsageToOpenAiChat(usage: OpenAiResponsesUsage): OpenAiChatUsage {
  const cached = usage.input_tokens_details?.cached_tokens ?? null
  const reasoning = usage.output_tokens_details?.reasoning_tokens ?? null
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    prompt_tokens_details: cached === null ? undefined : { cached_tokens: cached },
    completion_tokens_details: reasoning === null ? undefined : { reasoning_tokens: reasoning },
  }
}

/** openai-chat usage → openai-responses usage. The same rename, read the other way. */
export function openAiChatUsageToResponses(usage: OpenAiChatUsage): OpenAiResponsesUsage {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? null
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? null
  return {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens ?? sum([usage.prompt_tokens, usage.completion_tokens]),
    input_tokens_details: cached === null ? undefined : { cached_tokens: cached },
    output_tokens_details: reasoning === null ? undefined : { reasoning_tokens: reasoning },
  }
}

/**
 * Anthropic usage → openai-chat usage.
 *
 * `cache_creation_input_tokens` is **folded into** `prompt_tokens` rather than dropped: those tokens
 * were read by the model and billed, so leaving them out of the prompt total would under-report the
 * request. It is also stated as OpenRouter's `prompt_tokens_details.cache_write_tokens` — the one
 * openai-chat spelling a reader knows — because the fold alone hides the write premium from every
 * client pricing this response. The field is a subset of `prompt_tokens`, exactly as
 * `cached_tokens` is, so the total is unchanged; `usageToAnthropic` reads it back out.
 *
 * `completion_tokens_details.reasoning_tokens` is never synthesized — Anthropic reports no
 * counterpart, and an absent detail is honest where a zero would not be.
 */
export function usageToOpenAiChat(usage: AnthropicUsage): OpenAiChatUsage {
  const cached = usage.cache_read_input_tokens
  const written = usage.cache_creation_input_tokens
  const prompt = sum([usage.input_tokens, written, cached])
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.output_tokens,
    total_tokens: sum([prompt, usage.output_tokens]),
    prompt_tokens_details: promptTokensDetails(cached, written),
  }
}

/**
 * openai-chat usage → Anthropic usage.
 *
 * `cache_creation_input_tokens` is the write only an upstream that reports one states — OpenRouter's
 * `prompt_tokens_details.cache_write_tokens` — and null otherwise: plain openai-chat reports cache
 * *reads* only, and a router that guessed at the write would be inventing the one number an operator
 * reads to decide whether caching is paying for itself. A reported write is inside `prompt_tokens`,
 * so it is subtracted out of `input_tokens` alongside the read.
 *
 * `total_tokens` and `completion_tokens_details.reasoning_tokens` are dropped — Anthropic states
 * neither, and its total is derived from the fields above by every client that wants one.
 */
export function usageToAnthropic(usage: OpenAiChatUsage): AnthropicUsage {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? null
  const written = usage.prompt_tokens_details?.cache_write_tokens ?? null
  return {
    input_tokens: difference(usage.prompt_tokens, sum([cached, written])),
    output_tokens: usage.completion_tokens,
    cache_creation_input_tokens: written,
    cache_read_input_tokens: cached,
  }
}

/**
 * The `usage` block an Anthropic response states, built from openai-chat counts.
 *
 * `output_tokens` is required by the shape and is therefore the one count stated unconditionally;
 * everything else appears only when the upstream actually counted it. Same rule as everywhere else
 * here — a zero written for a number nobody measured is invented data — and one helper rather than
 * two, because the streaming and non-streaming halves of one dialect must agree about it.
 */
export function anthropicUsageCounts(usage: OpenAiChatUsage | null): AnthropicUsageCounts {
  const mapped = usage === null ? null : usageToAnthropic(usage)
  const counts: AnthropicUsageCounts = { output_tokens: mapped?.output_tokens ?? 0 }
  const input = mapped?.input_tokens ?? null
  if (input !== null) counts.input_tokens = input
  const cached = mapped?.cache_read_input_tokens ?? null
  if (cached !== null) counts.cache_read_input_tokens = cached
  const written = mapped?.cache_creation_input_tokens ?? null
  if (written !== null) counts.cache_creation_input_tokens = written
  // Anthropic's own spelling of the reasoning share of `output_tokens`; Claude Code reports it.
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? null
  if (reasoning !== null) counts.output_tokens_details = { thinking_tokens: reasoning }
  return counts
}

/** The `usage` an Anthropic response states: flat counts, and the thinking share where reported. */
export type AnthropicUsageCounts = Record<string, number | { readonly thinking_tokens: number }>

/** Absent when neither count was reported; `cache_write_tokens` stays off the wire when unreported. */
function promptTokensDetails(
  cached: number | null,
  written: number | null,
): OpenAiChatUsage["prompt_tokens_details"] {
  if (cached === null && written === null) return undefined
  return written === null
    ? { cached_tokens: cached }
    : { cached_tokens: cached, cache_write_tokens: written }
}

/** Null only when every term is null: one known term still makes a partial total worth reporting. */
function sum(values: readonly (number | null)[]): number | null {
  let total: number | null = null
  for (const value of values) {
    if (value === null) continue
    total = (total ?? 0) + value
  }
  return total
}

/** Clamped at zero: an upstream reporting more cached tokens than prompt tokens is wrong, and a
 * negative count would be a second wrong answer layered on the first. */
function difference(minuend: number | null, subtrahend: number | null): number | null {
  if (minuend === null) return null
  if (subtrahend === null) return minuend
  return Math.max(0, minuend - subtrahend)
}
