import { DEFAULT_OPENAI_CHAT_CEILING, type OpenAiChatCeiling } from "@multi-ai-router/core"
import { z } from "zod"
import { type CacheControl, cacheControlSchema } from "./cache-control-schema"

/**
 * The OpenAI Chat Completions request, in the two shapes translation needs — same split as
 * `shared/anthropic.ts`: `Parsed*` is what arrives, the unsuffixed family is what we emit.
 *
 * Some fields are declared here purely so they can be **refused by name** (`n`, `logprobs`,
 * `top_logprobs`, the legacy `functions` / `function_call`); `shared/reject.ts` owns that call.
 * `response_format` is carried (`shared/structured-output.ts`, `shared/structured-output-anthropic.ts`). The documented hints — `seed`,
 * `frequency_penalty`, `presence_penalty`, `logit_bias`, `user` — are deliberately absent instead,
 * because "not in the schema" is exactly what dropping them means
 * (docs/idea/06-protocol-translation.md#known-lossy-edges).
 *
 * `reasoning_effort` and `parallel_tool_calls` are named in both shapes because openai-responses
 * states the same two dials — `reasoning.effort` and `parallel_tool_calls` — so between those two
 * dialects they are carried rather than dropped. Toward `anthropic` they have no counterpart and
 * fall back to being a documented drop, which is why neither is required anywhere.
 */

/** A content part this build cannot represent, kept as data so it can be refused by name. */
export const UNSUPPORTED_PART = "__unsupported__"

const KNOWN_PART_TYPES: ReadonlySet<string> = new Set(["text", "image_url"])

/**
 * `cache_control` is OpenRouter's extension, read so a client's breakpoint reaches an Anthropic
 * upstream where it put it (`openai-chat-to-anthropic/request.ts`). No OpenAI dialect carries it.
 */
const textPart = z.object({
  type: z.literal("text"),
  text: z.string(),
  cache_control: cacheControlSchema,
})

/** `detail: "low" | "high"` is stripped: Anthropic has no per-image resolution hint. */
const imagePart = z.object({
  type: z.literal("image_url"),
  image_url: z.looseObject({ url: z.string() }),
  cache_control: cacheControlSchema,
})

/** Audio and file parts land here, and so does anything OpenAI adds after this was written. */
const unsupportedPart = z
  .looseObject({ type: z.string() })
  .refine((part) => !KNOWN_PART_TYPES.has(part.type), { message: "malformed content part" })
  .transform((part) => ({ type: UNSUPPORTED_PART, actual: part.type }) as const)

// Dispatched on `type` first: a part pays for its own parser only (see `anthropicBlockSchema`).
export const openAiChatPartSchema = z.union([
  z.discriminatedUnion("type", [textPart, imagePart]),
  unsupportedPart,
])

const contentSchema = z.union([z.string(), z.array(openAiChatPartSchema)])

/** `arguments` is optional because several OpenAI-compatible upstreams omit it on no-arg calls. */
const toolCallSchema = z.object({
  id: z.string(),
  function: z.object({ name: z.string(), arguments: z.string().optional() }),
})

export const openAiChatMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: contentSchema }),
  z.object({ role: z.literal("developer"), content: contentSchema }),
  z.object({ role: z.literal("user"), content: contentSchema }),
  z.object({
    role: z.literal("assistant"),
    content: contentSchema.nullish(),
    // `null` is what several upstreams answer beside plain text, and a client replays it.
    tool_calls: z.array(toolCallSchema).nullish(),
  }),
  z.object({
    role: z.literal("tool"),
    tool_call_id: z.string(),
    content: contentSchema.optional(),
  }),
])

/**
 * `strict` is read to carry it onto openai-responses, which states the same flag, and stripped
 * toward Anthropic; a tool with no `function` is refused by name in `shared/tools.ts`.
 */
export const openAiChatToolSchema = z.looseObject({
  type: z.string().optional(),
  function: z
    .looseObject({
      name: z.string(),
      description: z.string().optional(),
      parameters: z.record(z.string(), z.unknown()).optional(),
      strict: z.boolean().nullish().catch(undefined),
    })
    .optional(),
})

export const openAiChatToolChoiceSchema = z.union([
  z.enum(["none", "auto", "required"]),
  z.object({ type: z.literal("function"), function: z.looseObject({ name: z.string() }) }),
])

export const openAiChatRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(openAiChatMessageSchema).min(1),
  max_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  stop: z.union([z.string(), z.array(z.string())]).nullish(),
  stream: z.boolean().nullish(),
  tools: z.array(openAiChatToolSchema).optional(),
  tool_choice: openAiChatToolChoiceSchema.optional(),
  parallel_tool_calls: z.boolean().nullish(),
  // Kept as a free string rather than an enum: the effort words are the *provider's* vocabulary and
  // it has already grown twice past the four everyone remembers — OpenAI's published set is
  // `none | minimal | low | medium | high | xhigh | max`, and `none` means "do not think", not
  // "invalid". An enum here would `400` a dial the upstream accepts, which is the router picking the
  // model's behaviour — the one thing it never does.
  reasoning_effort: z.string().nullish(),
  // Carried toward openai-responses as `text.verbosity`. Lenient: it was stripped before it was
  // read, so a shape this build does not expect stays absent rather than becoming a `400`.
  verbosity: z.string().min(1).nullish().catch(undefined),
  n: z.number().int().nullish(),
  logprobs: z.boolean().nullish(),
  top_logprobs: z.number().int().nullish(),
  // Structured output. Loose here: toward openai-responses `shared/structured-output.ts` validates
  // the `json_schema` member it carries, and every other hop refuses on `type` alone.
  response_format: z.looseObject({ type: z.string() }).nullish(),
  // The caller's name for a conversation's cache prefix. Both OpenAI dialects spell it identically,
  // so toward openai-responses it is carried; toward anthropic it has no counterpart and is dropped.
  prompt_cache_key: z.string().nullish(),
  // OpenRouter's top-level automatic-caching marker; carried toward Anthropic only.
  cache_control: cacheControlSchema,
  // The pre-`tools` spelling of function calling. Declared only to be refused by name
  // (`assertNoLegacyFunctions`): stripping it would answer a tool-using caller with a turn that
  // never knew its functions existed.
  functions: z.unknown().optional(),
  function_call: z.unknown().optional(),
})

export type ParsedOpenAiChatRequest = z.infer<typeof openAiChatRequestSchema>
export type ParsedOpenAiChatMessage = z.infer<typeof openAiChatMessageSchema>
export type ParsedOpenAiChatContent = z.infer<typeof contentSchema>
export type ParsedOpenAiChatToolCall = z.infer<typeof toolCallSchema>
export type ParsedOpenAiChatTool = z.infer<typeof openAiChatToolSchema>
export type ParsedOpenAiChatToolChoice = z.infer<typeof openAiChatToolChoiceSchema>

/**
 * OpenRouter's extension of the dialect, not OpenAI's: an Anthropic-style prompt-cache breakpoint
 * on a content part (or the request). Written only toward a surface that states it carries one
 * (`ProviderSurface.cacheControl`); a strict upstream `400`s on it.
 */
export type OpenAiChatCacheControl = CacheControl

export interface OpenAiChatTextPart {
  readonly type: "text"
  readonly text: string
  readonly cache_control?: OpenAiChatCacheControl | undefined
}

export interface OpenAiChatImagePart {
  readonly type: "image_url"
  readonly image_url: { readonly url: string }
  readonly cache_control?: OpenAiChatCacheControl | undefined
}

export type OpenAiChatPart = OpenAiChatTextPart | OpenAiChatImagePart

export interface OpenAiChatToolCall {
  readonly id: string
  readonly type: "function"
  readonly function: { readonly name: string; readonly arguments: string }
  /** A Gemini-issued signature from an earlier turn, carried verbatim toward an openai-chat target
   * so a Gemini egress account can replay the call without re-deriving it. The translators carry only
   * a value already issued; absent for providers that never issued one, and the Gemini egress driver
   * remains responsible for signing unsigned foreign calls. */
  readonly extra_content?: { readonly google: { readonly thought_signature: string } } | undefined
}

export type OpenAiChatRole = "system" | "user" | "assistant" | "tool"

export interface OpenAiChatMessage {
  readonly role: OpenAiChatRole
  readonly content?: string | readonly OpenAiChatPart[] | undefined
  readonly tool_calls?: readonly OpenAiChatToolCall[] | undefined
  readonly tool_call_id?: string | undefined
}

export interface OpenAiChatTool {
  readonly type: "function"
  readonly function: {
    readonly name: string
    readonly description?: string | undefined
    readonly parameters: Record<string, unknown>
    /** Carried between the two OpenAI dialects only; absent means the upstream's default. */
    readonly strict?: boolean | undefined
  }
}

export type OpenAiChatToolChoice =
  | "none"
  | "auto"
  | "required"
  | { readonly type: "function"; readonly function: { readonly name: string } }

export interface OpenAiChatRequest {
  readonly model: string
  readonly messages: readonly OpenAiChatMessage[]
  /** Never emitted beside `max_completion_tokens`: see {@link chatCeiling}. */
  readonly max_tokens?: number | undefined
  readonly max_completion_tokens?: number | undefined
  readonly temperature?: number | undefined
  readonly top_p?: number | undefined
  readonly stop?: readonly string[] | undefined
  readonly stream?: boolean | undefined
  readonly stream_options?: { readonly include_usage: true } | undefined
  readonly tools?: readonly OpenAiChatTool[] | undefined
  readonly tool_choice?: OpenAiChatToolChoice | undefined
  readonly parallel_tool_calls?: boolean | undefined
  /** The caller's own word, never one this router picked. See the schema above. */
  readonly reasoning_effort?: string | undefined
  /** Automatic caching, toward a surface that carries it. See {@link OpenAiChatCacheControl}. */
  readonly cache_control?: OpenAiChatCacheControl | undefined
}

/**
 * The output ceiling under the one name this target accepts, as an object to spread into an emitted
 * body.
 *
 * **Exactly one of the two names is ever present, and emitting both is not the safe middle.** OpenAI
 * refuses `max_tokens` on a reasoning model whether or not the new name sits beside it, so a body
 * carrying both fails on precisely the models the new name exists for. Which one an upstream takes
 * is its driver's answer, defaulted here to the name every compatible vendor states — a translator
 * handed no answer still emits a ceiling rather than dropping the one the caller set.
 */
export function chatCeiling(
  value: number | undefined,
  ceiling: OpenAiChatCeiling = DEFAULT_OPENAI_CHAT_CEILING,
): Pick<OpenAiChatRequest, "max_tokens" | "max_completion_tokens"> {
  return ceiling === "max_completion_tokens"
    ? { max_completion_tokens: value }
    : { max_tokens: value }
}
