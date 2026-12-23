import type { Dialect } from "@multi-ai-router/core"
import type { TokenCounts } from "./tokens"

const COUNT_MAX = 2147483647
/**
 * A plain guard, not a schema parse: this runs several times per observed frame on the relay's
 * event loop, and the value is a fresh `JSON.parse` result, so a copy buys nothing.
 */
export function responseObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= COUNT_MAX
}
/**
 * The `usage` member of one parsed frame, wherever its dialect keeps it: on the root, inside
 * Anthropic's `message_start.message`, or inside a Responses event's `response`.
 */
export function statedUsage(
  dialect: Dialect,
  payload: unknown,
  event: string | undefined,
): unknown {
  const root = responseObject(payload)
  const type = root?.type ?? event
  const parent =
    dialect === "anthropic" && type === "message_start"
      ? responseObject(root?.message)
      : dialect === "openai-responses" && typeof type === "string" && type.startsWith("response.")
        ? responseObject(root?.response)
        : root
  return parent?.usage
}

/** Complete samples are atomic; Anthropic explicitly splits input/start and output/delta. */
export function readResponseUsage(
  dialect: Dialect,
  payload: unknown,
  event: string | undefined,
  previous: TokenCounts,
): { readonly counts: TokenCounts; readonly invalid: boolean } {
  const stated = statedUsage(dialect, payload, event)
  if (stated === undefined || stated === null) return { counts: previous, invalid: false }
  const type = responseObject(payload)?.type ?? event
  const usage = responseObject(stated)
  if (!usage) return { counts: previous, invalid: true }
  const fields =
    dialect === "openai-chat"
      ? ["prompt_tokens", "completion_tokens"]
      : ["input_tokens", "output_tokens"]
  const input = usage[fields[0] ?? ""]
  const output = usage[fields[1] ?? ""]
  const detailsKey = dialect === "openai-chat" ? "prompt_tokens_details" : "input_tokens_details"
  const details = responseObject(usage[detailsKey])
  if (
    dialect !== "anthropic" &&
    usage[detailsKey] !== undefined &&
    usage[detailsKey] !== null &&
    !details
  )
    return { counts: previous, invalid: true }
  // A null cache count is an upstream with no cache to report (Anthropic types it so): absent.
  const cache =
    (dialect === "anthropic"
      ? usage.cache_read_input_tokens
      : // DeepSeek, and some of Together's models, state the hit beside the details object.
        (details?.cached_tokens ??
        (dialect === "openai-chat"
          ? (usage.prompt_cache_hit_tokens ?? usage.cached_tokens)
          : undefined))) ?? undefined
  // Only OpenRouter states an OpenAI-shaped cache write (an Anthropic model behind it); every other
  // OpenAI-shaped upstream bills no separate write, so its absence is a measured zero.
  const write =
    (dialect === "anthropic" ? usage.cache_creation_input_tokens : details?.cache_write_tokens) ??
    undefined
  const values = [input, output, cache, write]
  if (values.some((value) => value !== undefined && !isCount(value)))
    return { counts: previous, invalid: true }
  if (values.every((value) => value === undefined)) return { counts: previous, invalid: false }
  const numericInput = typeof input === "number" ? input : undefined
  const numericOutput = typeof output === "number" ? output : undefined
  const numericCache = typeof cache === "number" ? cache : undefined
  const numericWrite = typeof write === "number" ? write : undefined
  if (dialect !== "anthropic") {
    // Cache belongs to this complete sample, never a maximum from an unrelated event. The input
    // total includes both cache components, so the uncached remainder is what is left of it.
    const cached = (numericCache ?? 0) + (numericWrite ?? 0)
    if (numericInput === undefined || cached > numericInput)
      return { counts: previous, invalid: true }
    const reasoning = reasoningTokens(dialect, usage)
    return {
      counts: {
        tokensIn: numericInput - cached,
        tokensOut:
          (numericOutput ?? 0) +
          (dialect === "openai-chat" && isCount(usage.total_tokens)
            ? outputOutsideCompletion(numericInput, numericOutput, usage.total_tokens as number)
            : 0),
        cacheReadTokens: numericCache ?? 0,
        cacheWriteTokens: numericWrite ?? 0,
        ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
      },
      invalid: false,
    }
  }
  if (numericInput === undefined && (numericCache !== undefined || numericWrite !== undefined))
    return { counts: previous, invalid: true }
  // The TTL split rides beside the write total. A malformed split only loses the split — the write
  // is still counted, priced at the 5-minute rate as before — rather than invalidating the reading.
  const oneHour = responseObject(usage.cache_creation)?.ephemeral_1h_input_tokens
  const numericOneHour = isCount(oneHour) ? (oneHour as number) : undefined
  // `message_start` is a complete input bundle: a field it leaves out is zero for that message. A
  // `message_delta` only restates what it names — several Anthropic-compatible upstreams repeat
  // `input_tokens` there without the cache fields — so an absent field keeps the earlier reading.
  const bundle = type === "message_start" && numericInput !== undefined
  const cacheWriteTokens = numericWrite ?? (bundle ? 0 : previous.cacheWriteTokens)
  const split =
    numericWrite !== undefined
      ? numericOneHour
      : bundle
        ? undefined
        : (numericOneHour ?? previous.cacheWrite1hTokens)
  return {
    counts: {
      tokensIn: numericInput ?? previous.tokensIn,
      tokensOut: Math.max(numericOutput ?? 0, previous.tokensOut),
      cacheReadTokens: numericCache ?? (bundle ? 0 : previous.cacheReadTokens),
      cacheWriteTokens,
      ...(split === undefined ? {} : { cacheWrite1hTokens: Math.min(split, cacheWriteTokens) }),
    },
    invalid: false,
  }
}

/**
 * Output an openai-chat upstream bills but leaves out of `completion_tokens`. xAI and Gemini count
 * reasoning only in `total_tokens`; where the total is prompt plus completion, as OpenAI's is, this
 * is zero. Read off the arithmetic, not the provider: an aggregator relays the same shape, and an
 * answer that already includes its reasoning is never counted twice.
 */
export function outputOutsideCompletion(
  prompt: number | null | undefined,
  completion: number | null | undefined,
  total: number | null | undefined,
): number {
  if (typeof prompt !== "number" || typeof total !== "number") return 0
  return Math.max(0, total - prompt - (completion ?? 0))
}

/**
 * The reasoning part of the output, where an OpenAI dialect states it. Like the 1-hour TTL split, a
 * malformed count loses only itself — the sample it rides in is still a reading — and an absent one
 * stays absent rather than becoming a zero nobody measured.
 */
function reasoningTokens(
  dialect: Exclude<Dialect, "anthropic">,
  usage: Record<string, unknown>,
): number | undefined {
  const details = responseObject(
    usage[dialect === "openai-chat" ? "completion_tokens_details" : "output_tokens_details"],
  )
  const value = details?.reasoning_tokens
  return isCount(value) ? (value as number) : undefined
}
