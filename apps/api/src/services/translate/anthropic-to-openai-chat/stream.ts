import { renderErrorBody } from "../../../errors/render"
import {
  blockDeltaSchema,
  blockStartSchema,
  eventType,
  mergeUsage,
  messageDeltaSchema,
  messageStartSchema,
  readBlockIndex,
} from "../shared/anthropic-stream-events"
import { type ChunkDelta, chatStreamChunk, type ToolCallDelta } from "../shared/chat-stream-chunk"
import { parseUpstreamError } from "../shared/errors"
import type { ResponsesRecoveryOptions } from "../shared/responses-snapshot-recovery"
import type { OpenAiFinishReason } from "../shared/stop-reason"
import { CONSERVATIVE_FINISH_REASON, isCut, toOpenAiFinishReason } from "../shared/stop-reason"
import { TranslationStreamError } from "../shared/stream-error"
import { createTruncationWatch } from "../shared/stream-truncated"
import { STRUCTURED_OUTPUT_TOOL } from "../shared/structured-output-anthropic"
import type { AnthropicUsage } from "../shared/usage"
import { parseAnthropicUsage, usageToOpenAiChat } from "../shared/usage"
import type { SseEvent, StreamTranslator } from "../sse/emit"
import { DONE, NO_EVENTS } from "../sse/emit"
import { frameJson, type SseFrame } from "../sse/parse"
import { createStructuredContent } from "./structured-content"
import { createToolBlocks } from "./tool-blocks"

/**
 * An Anthropic SSE stream → `chat.completion.chunk` events.
 *
 * The Anthropic order is the verified one and every event has a row in the table at
 * `docs/idea/06-protocol-translation.md#streaming-sse-event-mapping`:
 *
 * ```
 * message_start → content_block_start → content_block_delta* → content_block_stop
 *               → message_delta (stop_reason + usage.output_tokens) → message_stop
 * ```
 *
 * **`stop_reason` and `usage.output_tokens` arrive on `message_delta`, not `message_stop`**, and
 * several may arrive. So they are read there and stated once, at `message_stop`: a finish sent with
 * the first of them would miss a count that follows it.
 *
 * openai-chat has no block concept, so `content_block_start` / `content_block_stop` for text are
 * *implied* and emit nothing: a text delta simply becomes `delta.content`. Tool blocks are the
 * exception — their `start` carries the id and name that openai-chat puts on the first
 * `delta.tool_calls[]` entry (`tool-blocks.ts`).
 *
 * **The router's structured-output tool streams as `delta.content`.** A `tool_use` block named
 * `STRUCTURED_OUTPUT_TOOL` carries a `response_format` answer (`shared/structured-output-anthropic.ts`):
 * its `input_json_delta` fragments are the JSON text the client parses, so each leaves as a content
 * delta as it arrives, no `tool_calls` entry is opened, and the `tool_use` stop reads `stop`. What
 * becomes of text beside it is `structured-content.ts`'s.
 *
 * Dropped, as documented: `thinking` / `redacted_thinking` deltas (no counterpart) and `ping`.
 *
 * **A terminal chunk always states a finish reason, and an error always terminates the stream.**
 * Those two are one rule read from both ends, and both were wrong in a way that hung a client
 * rather than failing it (2026-09-06, opencode's `Failed to read … stream` on a long agent turn):
 *
 * - `finish_reason: null` means *different things* in the two dialects. Anthropic's `stop_reason`
 *   is legitimately null when nothing stated one — the Agent-SDK renderer emits exactly that for a
 *   turn whose stream ended mid-block (`claude-sdk/render/envelope.ts`, `finish`) — but openai-chat
 *   has no null finish: a chunk carrying one says "more is coming". Passing the absence through on
 *   the **terminal** chunk therefore ends a stream in which nothing ever finished, and a reader
 *   waiting for a finish reason is right to complain. So the mapping stays honest and unchanged
 *   ({@link toOpenAiFinishReason}); the terminal chunk falls back to
 *   {@link CONSERVATIVE_FINISH_REASON}, whose own doc calls it "the one claim that is safe to make
 *   blind".
 * - An upstream `error` mid-stream used to emit the error object and stop dead — no terminal chunk,
 *   no `[DONE]`, nothing. The client's reader hit EOF still expecting the stream to continue and
 *   threw a parse failure instead of surfacing the error it had just been handed. The error goes
 *   out first, so nothing can mask it, and the stream is then closed properly behind it.
 *
 * **A stream truncated at the transport still gets nothing** — see {@link StreamTranslator.flush}.
 * That case is different in kind: the upstream never said the message was over, so a synthesized
 * terminator would report a completion that did not happen. Here the upstream *did* end the
 * message; it only failed to name why, or named a failure. Both are stories with an ending.
 */

/** `created` is a caller-supplied value, never `Date.now()`: a translator holds no clock. */
export interface AnthropicToOpenAiChatStreamOptions extends ResponsesRecoveryOptions {
  /** Unix **seconds**, stamped on every chunk. */
  readonly created: number
  /** Caller explicitly requested the final usage-only Chat chunk. */
  readonly includeUsage?: boolean | undefined
  /** Used until `message_start` names the upstream's own id, and if it never does. */
  readonly id?: string | undefined
  /** Used until `message_start` names the model. The client's requested name is the right value. */
  readonly model?: string | undefined
  /** The request id an error event this translator authors carries (`shared/stream-truncated.ts`). */
  readonly requestId?: string | undefined
  /** The answer is due from the router's structured-output tool (`structured-content.ts`). */
  readonly structuredOutput?: boolean | undefined
}

export function anthropicToOpenAiChatStream(
  options: AnthropicToOpenAiChatStreamOptions,
): StreamTranslator {
  let id = options.id ?? ""
  let model = options.model ?? ""
  let usage: AnthropicUsage | null = null
  let stopReason: string | null | undefined
  let unrecognized: string | null = null
  let failure: TranslationStreamError | null = null
  /** A `message_delta` arrived: the upstream is ending the message, not cutting it. */
  let ending = false
  let closed = false
  const watch = createTruncationWatch("openai-chat", options.requestId)
  const tools = createToolBlocks()
  const structured = createStructuredContent({
    expected: options.structuredOutput,
    maximumPendingBytes: options.maximumPendingBytes,
  })

  function chunk(delta: ChunkDelta, finishReason: OpenAiFinishReason | null): SseEvent {
    return chatStreamChunk({ id, model, created: options.created }, delta, finishReason)
  }

  function toolCall(call: ToolCallDelta | null): readonly SseEvent[] {
    return call === null ? NO_EVENTS : [chunk({ tool_calls: [call] }, null)]
  }

  function content(text: string): readonly SseEvent[] {
    return text.length === 0 ? NO_EVENTS : [chunk({ content: text }, null)]
  }

  function onMessageStart(payload: unknown): readonly SseEvent[] {
    const parsed = messageStartSchema.safeParse(payload)
    const message = parsed.success ? parsed.data.message : null
    // Ids pass through verbatim so one stream is traceable across the seam; a minted id would make
    // the router's own view and the client's view of the same completion disagree.
    id = message?.id ?? id
    model = message?.model ?? model
    usage = parseAnthropicUsage(message?.usage)
    return [chunk({ role: "assistant", content: "" }, null)]
  }

  function onBlockStart(payload: unknown): readonly SseEvent[] {
    const parsed = blockStartSchema.safeParse(payload)
    if (!parsed.success) return NO_EVENTS
    const { index, content_block: block } = parsed.data

    if (block.type === "tool_use" && block.name === STRUCTURED_OUTPUT_TOOL) {
      if (structured.open(index, block.input)) return NO_EVENTS
      failure = new TranslationStreamError(
        "translation_pending_overflow",
        "The text before the structured answer exceeds the configured limit",
      )
      return onError({ error: { type: failure.errorClass, message: failure.message } })
    }
    if (block.type === "tool_use") return toolCall(tools.start(index, block))

    // A text block's `start` is implied on the openai side, but it may already carry text; a
    // `thinking` block, or anything a future model adds, has no counterpart and emits nothing.
    return block.type === "text" ? content(structured.text(block.text ?? "")) : NO_EVENTS
  }

  function onBlockDelta(payload: unknown): readonly SseEvent[] {
    const parsed = blockDeltaSchema.safeParse(payload)
    if (!parsed.success) return NO_EVENTS
    const { index, delta } = parsed.data

    if (delta.type === "text_delta") return content(structured.text(delta.text ?? ""))
    if (delta.type !== "input_json_delta") return NO_EVENTS

    if (structured.owns(index)) return content(structured.json(index, delta.partial_json ?? ""))
    return toolCall(tools.fragment(index, delta.partial_json ?? ""))
  }

  /** Anthropic sends "one or more" of these, cumulative: the message's end states what they add up to. */
  function onMessageDelta(payload: unknown): readonly SseEvent[] {
    const parsed = messageDeltaSchema.safeParse(payload)
    if (!parsed.success) return NO_EVENTS
    ending = true
    stopReason ??= parsed.data.delta?.stop_reason
    usage = mergeUsage(usage, parseAnthropicUsage(parsed.data.usage))
    return NO_EVENTS
  }

  /**
   * The terminal chunk, plus a usage chunk when the upstream counted.
   *
   * The caller must explicitly opt in with `stream_options.include_usage`. Upstream token
   * accounting is independent of these client frames. Missing counts stay null rather than zero.
   */
  function terminal(): readonly SseEvent[] {
    const base = toOpenAiFinishReason(stopReason)
    // See the response half: a call in the message makes the finish `tool_calls` even when the
    // vendor wrote `end_turn` beside it.
    const mapped =
      structured.seen() && stopReason === "tool_use"
        ? { value: "stop" as const, unrecognized: null }
        : tools.count() > 0 && (base.value === null || base.value === "stop")
          ? { value: "tool_calls" as const, unrecognized: base.unrecognized }
          : base
    unrecognized = mapped.unrecognized
    // This chunk *is* the last one, so an absent reason cannot travel as absence: see the module
    // note. The upstream ended the message without naming why — a turn whose stream stopped
    // mid-block is the common shape — and "the model stopped talking" is the safe blind claim.
    const finish = chunk({}, mapped.value ?? CONSERVATIVE_FINISH_REASON)
    const cut = isCut(mapped.value)
    const silent = tools.end(cut)
    const events = [
      ...content(structured.end(cut)),
      ...(silent.length === 0 ? [] : [chunk({ tool_calls: silent }, null)]),
      finish,
    ]
    if (options.includeUsage === true && usage !== null) {
      events.push({
        data: JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: options.created,
          model,
          choices: [],
          usage: usageToOpenAiChat(usage),
        }),
      })
    }
    return events
  }

  /**
   * An upstream error mid-stream: the error, then a proper close.
   *
   * The order is the point. The error goes first so a client that surfaces errors sees why the
   * answer stopped, and nothing that follows can mask it. Then the stream is terminated the way
   * every other ending is — a terminal chunk and `[DONE]` — because a reader
   * that has been handed an error still has to be able to *finish reading*. Emitting the error and
   * stopping dead left it waiting at EOF, which surfaced as a parse failure with the real cause
   * nowhere in sight.
   */
  function onError(payload: unknown): readonly SseEvent[] {
    const detail = parseUpstreamError(payload, 500)
    const body = renderErrorBody("openai-chat", 500, detail.message, detail.code ?? detail.type)
    closed = true
    return [{ data: JSON.stringify(body) }, chunk({}, CONSERVATIVE_FINISH_REASON), DONE]
  }

  /**
   * The message is over. `[DONE]` only after a `message_delta`: without one the answer was cut, and
   * is told so (`shared/stream-truncated.ts`), never handed a synthesized ending.
   */
  function end(): readonly SseEvent[] {
    closed = true
    return ending ? [...terminal(), DONE] : watch.end()
  }

  function translate(frame: SseFrame): readonly SseEvent[] {
    const payload = frameJson(frame)
    const type = eventType(frame.event, payload)

    switch (type) {
      case "message_start":
        return onMessageStart(payload)
      case "content_block_start":
        return onBlockStart(payload)
      case "content_block_delta":
        return onBlockDelta(payload)
      case "content_block_stop": {
        const index = readBlockIndex(payload)
        if (index === undefined) return NO_EVENTS
        return structured.owns(index)
          ? content(structured.close(index))
          : toolCall(tools.stop(index))
      }
      case "message_delta":
        return onMessageDelta(payload)
      case "message_stop":
        return end()
      case "error":
        return onError(payload)
      default:
        // `ping`, and anything Anthropic adds after this was written.
        return NO_EVENTS
    }
  }

  return {
    push: (frame) => (closed ? NO_EVENTS : watch.saw(translate(frame))),

    // `message_delta` arrived and `message_stop` did not: the completion is whole, and owed its end.
    flush: () => (closed ? NO_EVENTS : end()),

    truncated: watch.truncated,
    unrecognizedStopReason: () => unrecognized,
    translationFailure: () => failure,
  }
}
