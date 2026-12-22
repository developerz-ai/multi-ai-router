import { parseOpenAiChatRequest } from "../parse-ingress"
import type { AnthropicBlock, AnthropicRequest, AnthropicTextBlock } from "../shared/anthropic"
import { DEFAULT_MAX_TOKENS } from "../shared/anthropic"
import type { AnthropicTurn } from "../shared/anthropic-turns"
import {
  BLOCK_JOIN,
  blocksText,
  imageBlockFromUrl,
  mergeTurns,
  pushTurn,
} from "../shared/anthropic-turns"
import { AUTOMATIC_CACHE, lastMarker, marked } from "../shared/cache-control-schema"
import { type DropSink, IGNORE_DROPS } from "../shared/drops"
import type {
  ParsedOpenAiChatContent,
  ParsedOpenAiChatRequest,
  ParsedOpenAiChatToolCall,
} from "../shared/openai-chat"
import { anthropicReasoningFromEffort } from "../shared/reasoning-effort"
import {
  assertNoLegacyFunctions,
  assertTranslatableToAnthropic,
  rejectField,
} from "../shared/reject"
import {
  assertNoReservedTool,
  structuredOutputToAnthropic,
} from "../shared/structured-output-anthropic"
import { anthropicToolPolicy } from "../shared/tool-choice"
import { inputFromArguments, toolChoiceToAnthropic, toolsToAnthropic } from "../shared/tools"

/**
 * Chat Completions body → a `POST /v1/messages` body. Pure: no clock, no store, no network, no
 * logger (docs/idea/06-protocol-translation.md#design-rules).
 *
 * **Anthropic requires strict `user`/`assistant` alternation and OpenAI does not**, so this
 * direction is where the transcript is reshaped. Consecutive same-role turns are **merged**, never
 * reordered (`06-protocol-translation.md#message-roles-and-content-blocks`): merging concatenates content the model was
 * already going to read in that order, while reordering would change what it was told. Every
 * `role:"tool"` message becomes a `tool_result` block on a **user** turn, which is where Anthropic
 * puts results — several in a row therefore merge into one turn, exactly as Anthropic expects.
 *
 * **`reasoning_effort` becomes `output_config.effort`** — the same dial under Anthropic's name, with
 * `minimal` clamped to `low` and `none` stated as `thinking: {type: "disabled"}`
 * (`shared/reasoning-effort.ts`). A word Anthropic has no counterpart for is dropped and reported.
 *
 * **`tool_choice` is carried** (`required` → `{type: "any"}`, a named function → `{type: "tool"}`),
 * and a forced choice states `thinking: {type: "disabled"}`: Anthropic's dialect refuses a forced tool
 * beside extended thinking, and a compatible upstream (MiniMax) ignores the force instead of refusing,
 * answering in prose.
 *
 * **`response_format` is carried as a forced tool call** (`shared/structured-output-anthropic.ts`),
 * with thinking disabled; beside the caller's own `tools` it is refused.
 *
 * **Cache breakpoints are kept where the client put them.** OpenRouter's `cache_control` on a part
 * lands on the block that part became — a marked system message keeps its own system block, a marked
 * tool message marks its `tool_result` — and, toward a target that takes it, a top-level marker
 * stays top-level. A request with no
 * marker at all gets Anthropic's automatic one when `options.automaticCache` says the target takes
 * it: Anthropic caches only at a breakpoint, so without one an agent loop re-bills its whole prefix
 * every turn. Never beside a client's own marker — both count toward Anthropic's cap of four.
 *
 * Refused: `logprobs`, `top_logprobs`, `n > 1`, a `response_format` beside `tools`, audio and file parts, and a `tool_call_id` matching no call earlier in the transcript. Dropped, as
 * documented: `seed`, `frequency_penalty`, `presence_penalty`, `logit_bias`, `user`,
 * `strict`, and image `detail`.
 */

export interface OpenAiChatToAnthropicOptions {
  readonly defaultMaxTokens?: number | undefined
  /** Where a dropped field is reported. Absent, drops are silent (`shared/drops.ts`). */
  readonly onDrop?: DropSink | undefined
  /** The target takes Anthropic's top-level automatic `cache_control`. Absent means it does not. */
  readonly automaticCache?: boolean | undefined
}

/** @throws TranslationError (400) naming the field that has no anthropic representation. */
export function openAiChatToAnthropicRequest(
  body: unknown,
  options: OpenAiChatToAnthropicOptions = {},
): AnthropicRequest {
  return openAiChatToAnthropicRequestFromParsed(parseOpenAiChatRequest(body), options)
}

/** {@link openAiChatToAnthropicRequest} over a body already parsed once for every candidate (`dataplane/translate-body.ts`). */
export function openAiChatToAnthropicRequestFromParsed(
  request: ParsedOpenAiChatRequest,
  options: OpenAiChatToAnthropicOptions = {},
): AnthropicRequest {
  assertTranslatableToAnthropic(request)
  assertNoLegacyFunctions(request)
  assertNoReservedTool(request.tools)
  const structured = structuredOutputToAnthropic(request.response_format, request.tools)

  const system: AnthropicTextBlock[] = []
  const turns: AnthropicTurn[] = []
  // Ids seen on an assistant turn, so a result naming a call that never happened is refused rather
  // than handed upstream to fail there with a message about a body we wrote.
  const calls = new Set<string>()

  for (const [index, message] of request.messages.entries()) {
    const at = `messages[${index}]`
    switch (message.role) {
      case "system":
      case "developer": {
        // Anthropic has one top-level system prompt, wherever OpenAI put its system turns.
        const text = contentText(message.content, at, "system prompt")
        if (text.length > 0)
          system.push({ type: "text", text, ...marked(lastMarker(message.content)) })
        break
      }
      case "user":
        pushTurn(turns, "user", contentBlocks(message.content, at))
        break
      case "assistant":
        pushTurn(
          turns,
          "assistant",
          assistantBlocks(message.content, message.tool_calls, calls, at),
        )
        break
      case "tool":
        if (!calls.has(message.tool_call_id)) {
          rejectField(
            `${at}.tool_call_id`,
            "matches no `tool_calls` entry earlier in the transcript, so it has no `tool_use` block to attach to",
          )
        }
        pushTurn(turns, "user", [
          {
            type: "tool_result",
            tool_use_id: message.tool_call_id,
            content: contentText(message.content, at, "tool result"),
            ...marked(lastMarker(message.content)),
          },
        ])
        break
    }
  }

  const messages = mergeTurns(turns)
  if (messages.length === 0) {
    rejectField("messages", "carries no user or assistant turn: an anthropic request needs one")
  }

  // The structured-output force carries no parallel policy: it is the only tool in the request.
  const policy =
    structured === undefined
      ? anthropicToolPolicy(
          request.tool_choice === undefined
            ? undefined
            : toolChoiceToAnthropic(request.tool_choice),
          request.parallel_tool_calls,
          request.tools !== undefined && request.tools.length > 0,
        )
      : anthropicToolPolicy(structured.tool_choice, undefined, true)
  return {
    model: request.model,
    messages,
    max_tokens:
      request.max_completion_tokens ??
      request.max_tokens ??
      options.defaultMaxTokens ??
      DEFAULT_MAX_TOKENS,
    system: systemPrompt(system),
    temperature: request.temperature ?? undefined,
    top_p: request.top_p ?? undefined,
    stop_sequences: stopSequences(request.stop),
    stream: request.stream ?? undefined,
    tools:
      structured?.tools ??
      (request.tools === undefined ? undefined : toolsToAnthropic(request.tools)),
    tool_choice: policy.tool_choice,
    ...anthropicReasoningFromEffort(
      request.reasoning_effort,
      "reasoning_effort",
      options.onDrop ?? IGNORE_DROPS,
    ),
    // Last, so it wins over `reasoning_effort`: a forced tool call and thinking cannot share a request.
    ...(policy.thinking === undefined ? {} : { thinking: policy.thinking }),
    // Top-level only toward a surface that states it takes the field: a compatible vendor's clone of
    // the Messages API may predate automatic caching and refuse it. Block-level markers are the
    // dialect's own and go everywhere.
    ...(options.automaticCache === true
      ? marked(request.cache_control ?? (hasMarker(request) ? undefined : AUTOMATIC_CACHE))
      : {}),
  }
}

/** Joined, as before — unless a block carries a breakpoint, whose position only blocks can hold. */
function systemPrompt(blocks: readonly AnthropicTextBlock[]): AnthropicRequest["system"] {
  if (blocks.length === 0) return undefined
  if (blocks.some((block) => block.cache_control !== undefined)) return blocks
  return blocks.map((block) => block.text).join(BLOCK_JOIN)
}

function hasMarker(request: ParsedOpenAiChatRequest): boolean {
  return request.messages.some((message) => lastMarker(message.content) !== undefined)
}

function assistantBlocks(
  content: ParsedOpenAiChatContent | null | undefined,
  toolCalls: readonly ParsedOpenAiChatToolCall[] | null | undefined,
  calls: Set<string>,
  at: string,
): AnthropicBlock[] {
  const blocks = contentBlocks(content ?? undefined, at)
  for (const [index, call] of (toolCalls ?? []).entries()) {
    calls.add(call.id)
    blocks.push({
      type: "tool_use",
      id: call.id,
      name: call.function.name,
      input: inputFromArguments(
        call.function.arguments,
        `${at}.tool_calls[${index}].function.arguments`,
      ),
    })
  }
  return blocks
}

function contentBlocks(content: ParsedOpenAiChatContent | undefined, at: string): AnthropicBlock[] {
  if (content === undefined) return []
  if (typeof content === "string") {
    // Anthropic rejects an empty text block; an empty OpenAI content string is simply no content.
    return content.length === 0 ? [] : [{ type: "text", text: content }]
  }

  const blocks: AnthropicBlock[] = []
  for (const [index, part] of content.entries()) {
    const field = `${at}.content[${index}]`
    switch (part.type) {
      case "text":
        if (part.text.length > 0)
          blocks.push({ type: "text", text: part.text, ...marked(part.cache_control) })
        break
      case "image_url":
        blocks.push({
          ...imageBlockFromUrl(part.image_url.url, `${field}.image_url.url`),
          ...marked(part.cache_control),
        })
        break
      default:
        rejectField(`${field}.type`, `\`${part.actual}\` has no anthropic counterpart`)
    }
  }
  return blocks
}

/** A system prompt and a tool result are both plain text on the Anthropic side. */
function contentText(
  content: ParsedOpenAiChatContent | undefined,
  at: string,
  purpose: string,
): string {
  return blocksText(contentBlocks(content, at), `${at}.content`, purpose)
}

function stopSequences(stop: ParsedOpenAiChatRequest["stop"]): readonly string[] | undefined {
  if (stop === null || stop === undefined) return undefined
  const list = typeof stop === "string" ? [stop] : stop
  return list.length === 0 ? undefined : list
}
