import type { ReasoningSeal } from "../../crypto/reasoning-seal"
import { parseAnthropicRequest } from "../parse-ingress"
import type {
  ParsedAnthropicBlock,
  ParsedAnthropicMessage,
  ParsedAnthropicRequest,
} from "../shared/anthropic"
import {
  documentText,
  dropBlock,
  imageUrlFromSource,
  readImageSource,
  systemText,
  toolResultParts,
} from "../shared/anthropic-blocks"
import { clearedSystemTurns, systemTurnText } from "../shared/anthropic-system-turns"
import { type DropSink, IGNORE_DROPS } from "../shared/drops"
import type {
  OpenAiResponsesItem,
  OpenAiResponsesPart,
  OpenAiResponsesRequest,
} from "../shared/openai-responses"
import { anthropicAskedForReasoning, openAiEffortFromAnthropic } from "../shared/reasoning-effort"
import {
  assertNoAnthropicStructuredOutput,
  assertNoStopSequence,
  rejectField,
} from "../shared/reject"
import { replayedReasoningItem } from "../shared/sealed-reasoning"
import { toolChoiceForOpenAiChat } from "../shared/tool-choice"
import {
  argumentsFromInput,
  toolChoiceToOpenAiResponses,
  toolsToOpenAiChat,
  toolsToOpenAiResponses,
} from "../shared/tools"

/**
 * `POST /v1/messages` body → an OpenAI Responses body. Pure: no clock, no store, no network, no
 * logger (docs/idea/06-protocol-translation.md#design-rules).
 *
 * Responses takes a **flat list of items** rather than a transcript of messages, which is the whole
 * structural difference from the openai-chat sibling:
 *
 * 1. `system` leaves the list entirely and becomes `instructions` — moved to a leading `developer`
 *    item after the alias, toward a model that does not cache it (`shared/responses-model-dials.ts`).
 * 2. A turn becomes one `message` item, with `tool_use` and `tool_result` blocks carved out of it
 *    as `function_call` / `function_call_output` items **at the position they were found**. A turn
 *    interleaving text with calls therefore yields more than one message item, which is the cheaper
 *    loss: the alternative reorders the model's own output relative to the calls it made.
 * 3. **Nothing merges across turns.** The openai-chat sibling folds consecutive same-role messages
 *    together only because several chat-compatible upstreams reject two adjacent `user` messages
 *    that OpenAI itself accepts — a claim about those upstreams, not about a dialect. Responses has
 *    no alternation requirement at all and each Anthropic turn is already one item, so folding here
 *    would be a transformation with nothing asking for it.
 *
 * Reasoning: `output_config.effort` becomes `reasoning.effort` (a `thinking` budget with no effort
 * lands in a bucket, `shared/reasoning-effort.ts`), and a client that asked for thinking at all gets
 * `reasoning.summary: "auto"` so the upstream writes a summary that travels back as a `thinking`
 * block. `include: ["reasoning.encrypted_content"]` is requested **only under the selected account's
 * reasoning seal**: the handle is bound to the account that minted it, so it travels back to the
 * client sealed for that account and is replayed as a `reasoning` item only when the same account's
 * seal opens it (`shared/sealed-reasoning.ts`) — which keeps a reasoning model's tool loop on one
 * cacheable prefix. Without a seal nothing is requested, as before.
 *
 * Dropped silently, as documented: `top_k`, `cache_control`, `thinking` / `redacted_thinking`
 * blocks the seal does not open (Anthropic's own, router-tagged `mar1:` ones, another account's),
 * `metadata`, and any `anthropic-beta` opt-in (a header, handled by the transport). Dropped
 * and **reported** through `options.onDrop`: server-side and built-in tools, a `tool_choice` naming
 * one, non-text documents, and any block type the target cannot carry; an image inside a
 * `tool_result` is hoisted into a user message item after the `function_call_output`. Refused: a
 * stated `stop_sequences` (the dialect has no stop parameter), a stated `output_config.format` or
 * `output_format` (Anthropic's own structured-output constraint, which this dialect cannot carry),
 * an image on an assistant turn, and anything that is not a valid Anthropic request.
 */

/** What a drop report calls the thing an Anthropic block would have landed in on this side. */
const TARGET = "an openai-responses item"

export interface AnthropicToOpenAiResponsesOptions {
  /** Where a dropped field is reported. Absent, drops are silent (`shared/drops.ts`). */
  readonly onDrop?: DropSink | undefined
  /** The selected account's seal; absent, reasoning state is neither requested nor replayed. */
  readonly reasoningSeal?: ReasoningSeal | undefined
}

const USER_TOOL_USE =
  "carries a `tool_use` block on a user turn, which openai-responses cannot express"

const ASSISTANT_IMAGE =
  "is an `image` block on an assistant turn, which openai-responses cannot express: assistant content holds `output_text` and `refusal` only"

/** @throws TranslationError (400) naming the field that has no openai-responses representation. */
export function anthropicToOpenAiResponsesRequest(
  body: unknown,
  options: AnthropicToOpenAiResponsesOptions = {},
): OpenAiResponsesRequest {
  return anthropicToOpenAiResponsesRequestFromParsed(parseAnthropicRequest(body), options)
}

/** {@link anthropicToOpenAiResponsesRequest} over a body already parsed once for every candidate (`dataplane/translate-body.ts`). */
export function anthropicToOpenAiResponsesRequestFromParsed(
  request: ParsedAnthropicRequest,
  options: AnthropicToOpenAiResponsesOptions = {},
): OpenAiResponsesRequest {
  const onDrop = options.onDrop ?? IGNORE_DROPS

  // openai-responses states no stop parameter at all, and `shared/reject.ts` owns that rule for both
  // dialects that spell it — the same field under two names cannot be servable from one and not the
  // other.
  assertNoStopSequence(request.stop_sequences, "stop_sequences")

  // The third spelling of the same feature, refused for the same reason: a JSON-Schema constraint
  // the caller will parse cannot be carried onto a dialect that states none.
  assertNoAnthropicStructuredOutput(request)

  const input: OpenAiResponsesItem[] = []
  const cleared = clearedSystemTurns(request.messages)
  for (const [index, message] of request.messages.entries()) {
    const at = `messages[${index}]`
    if (message.role !== "system") appendMessage(input, message, at, onDrop, options.reasoningSeal)
    else if (!cleared(index)) {
      // In place, as `developer`: the top-level `system` is the only `instructions`.
      const text = systemTurnText(message, at, onDrop, TARGET)
      if (text.length > 0) {
        input.push({ type: "message", role: "developer", content: [{ type: "input_text", text }] })
      }
    }
  }

  const instructions = systemText(request.system)
  // Through the openai-chat shape deliberately: the two differ by one level of nesting, and a
  // second path would be a second copy of the JSON-Schema validation that could disagree with it.
  const chatTools =
    request.tools === undefined ? undefined : toolsToOpenAiChat(request.tools, onDrop)
  const emptied = chatTools?.length === 0
  const toolChoice = toolChoiceForOpenAiChat(request.tool_choice, chatTools, onDrop)

  // `undefined` members are dropped by `JSON.stringify` on the way out, so an absent field stays
  // absent rather than becoming an explicit null the upstream has to interpret.
  return {
    model: request.model,
    input,
    instructions: instructions.length === 0 ? undefined : instructions,
    max_output_tokens: request.max_tokens,
    temperature: request.temperature,
    top_p: request.top_p,
    stream: request.stream,
    tools: chatTools === undefined || emptied ? undefined : toolsToOpenAiResponses(chatTools),
    // OpenAI refuses a parallel policy beside no tools, so it goes with the list it governed.
    parallel_tool_calls:
      emptied || request.tool_choice?.disable_parallel_tool_use === undefined
        ? undefined
        : !request.tool_choice.disable_parallel_tool_use,
    tool_choice: toolChoice === undefined ? undefined : toolChoiceToOpenAiResponses(toolChoice),
    reasoning: reasoningFor(request),
    // The caller's own word only; the per-model default is applied after the alias.
    text:
      request.output_config?.verbosity === undefined
        ? undefined
        : { verbosity: request.output_config.verbosity },
    // The router holds no conversation state and an Anthropic client has no way to name a stored
    // response on its next turn, so one left behind is litter nobody can reference or delete.
    store: false,
    include: options.reasoningSeal === undefined ? undefined : ["reasoning.encrypted_content"],
  }
}

function appendMessage(
  items: OpenAiResponsesItem[],
  message: ParsedAnthropicMessage,
  at: string,
  onDrop: DropSink,
  seal: ReasoningSeal | undefined,
): void {
  const blocks: readonly ParsedAnthropicBlock[] =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content

  const role = message.role
  // `input_text` on a user turn, `output_text` on an assistant one — Responses spells them apart,
  // and a part named for the wrong direction is rejected by the upstream rather than reinterpreted.
  const textType = role === "assistant" ? "output_text" : "input_text"
  let parts: OpenAiResponsesPart[] = []

  /** Closes the message item under construction so the next tool item follows it in order. */
  function flush(): void {
    if (parts.length === 0) return
    items.push({ type: "message", role, content: parts })
    parts = []
  }

  for (const [index, block] of blocks.entries()) {
    const field = `${at}.content[${index}]`
    switch (block.type) {
      case "text":
        if (block.text.length > 0) parts.push({ type: textType, text: block.text })
        break
      case "image": {
        const source = readImageSource(block.source, field, onDrop)
        if (source === null) break
        if (role === "assistant") rejectField(field, ASSISTANT_IMAGE)
        parts.push({ type: "input_image", image_url: imageUrlFromSource(source) })
        break
      }
      case "tool_use":
        if (role === "user") rejectField(`${at}.content`, USER_TOOL_USE)
        flush()
        items.push({
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: argumentsFromInput(block.input),
        })
        break
      case "tool_result": {
        // Keep the entire user turn's replies adjacent; user text/images follow the run.
        const result = toolResultParts(block, field, onDrop)
        items.push({
          type: "function_call_output",
          call_id: block.tool_use_id,
          output: result.text,
        })
        parts.push(
          ...result.images.map((source) => ({
            type: "input_image" as const,
            image_url: imageUrlFromSource(source),
          })),
        )
        break
      }
      case "document": {
        const text = documentText(block, field, onDrop)
        if (text !== null && text.length > 0) parts.push({ type: textType, text })
        break
      }
      case "thinking":
      case "redacted_thinking": {
        // Never as plain text: that would put the model's own scratchpad into the transcript as if
        // a participant had said it. Only a block this account's seal opens comes back, as itself.
        const replay =
          block.type === "thinking"
            ? replayedReasoningItem(block.thinking, block.signature, seal)
            : replayedReasoningItem("", block.data, seal)
        if (replay !== null && role === "assistant") {
          flush()
          items.push(replay)
        }
        break
      }
      case "tool_addition":
      case "tool_removal":
        // Only meaningful inside a `system` turn (`anthropic-system-turns.ts`).
        dropBlock(onDrop, field, block.type, TARGET)
        break
      default:
        // The provider's own artifacts (`server_tool_use`, `web_search_tool_result`, …), whose
        // visible outcome is already in the text blocks beside them.
        dropBlock(onDrop, field, block.actual, TARGET)
    }
  }

  flush()
}

function reasoningFor(request: ParsedAnthropicRequest): OpenAiResponsesRequest["reasoning"] {
  if (!anthropicAskedForReasoning(request)) return undefined
  const effort = openAiEffortFromAnthropic(request)
  return effort === undefined ? { summary: "auto" } : { effort, summary: "auto" }
}
