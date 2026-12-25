import type { OpenAiChatCeiling } from "@multi-ai-router/core"
import {
  applyResponsesModelDials,
  disableThinkingDefaultForForcedTool,
  type TranslationContext,
  type TranslationPair,
} from "../translate"
import type { TranslationDrop } from "../translate/shared/drops"
import { isRecord } from "../translate/shared/is-record"
import { REFUSED_BY_SURFACE, type ResponsesEgressRules } from "../translate/shared/responses-egress"
import { type ConversationReuse, type Converted, createBodyConverter } from "./body-converter"
import { effectiveCacheKey } from "./egress/cache-key-header"
import { type AccountReasoningSeal, withReasoningSeal } from "./reasoning-seal-context"

/**
 * The upstream body a translate candidate sends — built lazily, and at most once per target shape.
 *
 * This is the one place `06-protocol-translation.md`'s "full parse only on demand" rule is spent.
 * A chain whose candidates are all passthrough never touches this module, so the parse is not on
 * the hot path; a chain that mixes modes pays for it only if a translated candidate is actually
 * reached, and a failover from one openai-chat account to another reuses the conversion rather
 * than redoing it.
 *
 * The schema parse is spent once per request too (`client-body.ts`); only the conversion runs per
 * shape (`body-converter.ts`).
 *
 * The **model** is re-applied per attempt rather than baked into the cached conversion. Two
 * accounts of the same dialect can carry different alias maps — `sonnet` to `glm-4.7` on one and
 * to `k3` on the next — and the model is the only field a *rename* can move.
 *
 * The openai-chat ceiling and omitted Anthropic token default vary per account and are keyed into
 * the conversion cache. `max_tokens` and `max_completion_tokens` are two names
 * for one field and only the translator that emits the body gets to decide which one it writes
 * (`OpenAiChatCeiling`). A chain of accounts that agree — the ordinary case — still converts once.
 */

export interface TranslatedRequestBody {
  /**
   * The bytes for this candidate.
   *
   * @throws TranslationError (400) naming the field with no representation in the target dialect,
   * or saying the body is not JSON at all. Thrown before any upstream call.
   */
  includeUsage(): boolean
  bodyFor(
    pair: TranslationPair,
    upstreamModel: string,
    chatCeiling: OpenAiChatCeiling,
    defaultMaxTokens?: number,
    responsesEgress?: ResponsesEgressRules,
    /**
     * Present when the target surface keys its prompt cache by `prompt_cache_key`: the caller's own
     * key is sent, else `fallback` — the router's session key (`egress/cache-key-header.ts`). Absent,
     * the field is left exactly as the conversion wrote it.
     */
    cacheKey?: PromptCacheKeying,
    /**
     * The selected account's reasoning seal. Present, the conversion is keyed by the account too:
     * a body carrying one account's sealed reasoning is never handed to another.
     */
    reasoningSeal?: AccountReasoningSeal,
    /** The target reads `cache_control` on a written body. Keyed into the conversion like the ceiling. */
    cacheControl?: boolean,
  ): Uint8Array
  /**
   * The caller's parameters a conversion for this pair and surface removed because the surface
   * refuses them, in the caller's own names — what `x-router-dropped-params` states on the answer.
   * Empty before that conversion ran, and for every surface that refuses nothing.
   */
  surfaceDropped(
    pair: TranslationPair,
    responsesEgress: ResponsesEgressRules | undefined,
  ): readonly string[]
  /** Whether the client asked for a stream — read from the cached parse; false before one. */
  clientStreams(): boolean
  /**
   * Whether an openai-chat client constrained the answer to JSON (`response_format`) — read from
   * the cached parse; false before one. The two other dialects' spellings are refused or kept
   * native, so no answer of theirs is ever the router's structured-output call.
   */
  structuredOutput(): boolean
  /**
   * The caller's `prompt_cache_key` — read from the cached parse; undefined before one. Both OpenAI
   * dialects spell it this way and Anthropic states none, so the ingress name is the only one read.
   */
  promptCacheKey(): string | undefined
}

export interface PromptCacheKeying {
  readonly fallback: string | undefined
  /** The surface also reads a body `session_id` as its sticky key; it gets the same key. */
  readonly sessionId?: boolean | undefined
}

/** OpenRouter's stated ceiling on `session_id`; a longer caller key is left to `prompt_cache_key`. */
const SESSION_ID_MAX_LENGTH = 256

/**
 * Told once per conversion, with everything the translator dropped by name — one report per target
 * shape, not one per field, so a long transcript full of `web_search_tool_result` blocks costs a
 * single log line. Never called for a conversion that dropped nothing.
 */
export type DropReport = (pair: TranslationPair, drops: readonly TranslationDrop[]) => void

export function createTranslatedRequestBody(
  bytes: Uint8Array,
  context: TranslationContext,
  report?: DropReport,
  reuse?: ConversationReuse,
): TranslatedRequestBody {
  // Keyed by target *shape*, not target dialect: see the ceiling note above.
  const converted = new Map<string, Converted>()
  // What the surface refused depends on the body, the pair and the surface rules alone, so every
  // shape sharing those three agrees about it.
  const refused = new Map<string, readonly string[]>()
  const refusalKey = (pair: TranslationPair, rules: ResponsesEgressRules | undefined): string =>
    `${pair.ingress}|${pair.egress}|${egressKey(rules)}`
  const converter = createBodyConverter(bytes, reuse)
  const field = (name: string): unknown => converter.client().field(name)

  const callerCacheKey = (): string | undefined => {
    const key = field("prompt_cache_key")
    return typeof key === "string" ? key : undefined
  }

  return {
    includeUsage() {
      // Only read the cached cross-dialect parse: passthrough pays no extra decode or parse.
      const options = field("stream_options")
      return isRecord(options) && options.include_usage === true
    },
    clientStreams: () => field("stream") === true,
    structuredOutput() {
      const format = field("response_format")
      return isRecord(format) && (format.type === "json_object" || format.type === "json_schema")
    },
    promptCacheKey: callerCacheKey,
    surfaceDropped: (pair, responsesEgress) => refused.get(refusalKey(pair, responsesEgress)) ?? [],
    bodyFor(
      pair,
      upstreamModel,
      chatCeiling,
      defaultMaxTokens,
      responsesEgress,
      keying,
      sealed,
      cacheControl = false,
    ) {
      const effectiveDefault = defaultMaxTokens ?? context.defaultMaxTokens
      const shape = `${pair.egress}|${chatCeiling}|${effectiveDefault ?? "fallback"}|${egressKey(responsesEgress)}|${sealed?.accountId ?? ""}|${cacheControl}`
      let translated = converted.get(shape)
      if (translated === undefined) {
        const drops: TranslationDrop[] = []
        const shapeContext = withReasoningSeal(
          {
            ...context,
            chatCeiling,
            cacheControl,
            defaultMaxTokens: effectiveDefault,
            responsesEgress,
            onDrop: (drop) => void drops.push(drop),
          },
          sealed,
        )
        translated = converter.convert(pair, shapeContext, drops)
        converted.set(shape, translated)
        if (drops.length > 0) report?.(pair, drops)
        refused.set(
          refusalKey(pair, responsesEgress),
          drops.filter((drop) => drop.reason === REFUSED_BY_SURFACE).map((drop) => drop.field),
        )
      }
      // Last, and unconditionally: the account's alias map is the operator saying which name this
      // upstream bills, and it must survive whatever the conversion put there.
      const withModel: Record<string, unknown> = { ...translated.body, model: upstreamModel }
      // Per request, not per shape: the cached conversion is shared by every account in the chain.
      // Only toward a surface that keys its cache, and the caller's own key first even when the
      // conversion had no field to carry it in (Responses -> chat drops it).
      if (keying !== undefined) {
        const caller = effectiveCacheKey(withModel.prompt_cache_key, callerCacheKey())
        const cacheKey = effectiveCacheKey(caller, keying.fallback)
        if (cacheKey !== undefined) withModel.prompt_cache_key = cacheKey
        if (
          keying.sessionId === true &&
          cacheKey !== undefined &&
          cacheKey.length <= SESSION_ID_MAX_LENGTH
        ) {
          withModel.session_id = cacheKey
        }
      }
      // The dials decided by the *upstream* model (post-alias, the billed name) rather than the
      // conversion shape, so they are applied here and not baked into the cached body. Toward
      // openai-chat: a forced tool to a think-by-default vendor is sent `enable_thinking: false`
      // (`translate/shared/thinking-default.ts`). Toward openai-responses: the system prompt's
      // placement and the `text.verbosity` default (`translate/shared/responses-model-dials.ts`).
      const outgoing =
        pair.egress === "openai-chat" && context.thinkingDefaultModels !== undefined
          ? disableThinkingDefaultForForcedTool(
              withModel,
              upstreamModel,
              context.thinkingDefaultModels,
            )
          : pair.egress === "openai-responses"
            ? applyResponsesModelDials(withModel, upstreamModel, responsesEgress)
            : withModel
      return converter.serialize(outgoing, translated)
    },
  }
}

/** Part of the conversion cache key: two accounts with different surface rules convert separately. */
function egressKey(rules: ResponsesEgressRules | undefined): string {
  if (rules === undefined) return "default"
  return [
    rules.requireStream,
    rules.requireInstructions,
    rules.unsupportedFields.join(","),
    rules.stripLookaroundPatterns,
  ].join("|")
}
