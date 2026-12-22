import {
  blockDeltaSchema,
  blockStartSchema,
  eventType,
  mergeUsage,
  messageDeltaSchema,
  messageStartSchema,
  readBlockIndex,
  startedArguments,
} from "../shared/anthropic-stream-events"
import type { ResponsesRecoveryOptions } from "../shared/responses-snapshot-recovery"
import { createResponsesStreamEmitter } from "../shared/responses-stream"
import { toOpenAiFinishReason, toResponsesCompletion } from "../shared/stop-reason"
import { createTruncationWatch } from "../shared/stream-truncated"
import type { AnthropicUsage } from "../shared/usage"
import { openAiChatUsageToResponses, parseAnthropicUsage, usageToOpenAiChat } from "../shared/usage"
import type { SseEvent, StreamTranslator } from "../sse/emit"
import { NO_EVENTS } from "../sse/emit"
import { frameJson } from "../sse/parse"

/**
 * An Anthropic SSE stream → openai-responses SSE events.
 *
 * The Anthropic order is the verified one and every event has a row in the table at
 * `docs/idea/06-protocol-translation.md#streaming-sse-event-mapping`:
 *
 * ```
 * message_start → content_block_start → content_block_delta* → content_block_stop
 *               → message_delta (stop_reason + usage.output_tokens) → message_stop
 * ```
 *
 * **`stop_reason` and `usage.output_tokens` arrive on `message_delta`, not `message_stop`.** A
 * translator that waits for them on `message_stop` emits a terminal object with no status and no
 * token counts, which is the single most likely way to get this direction wrong.
 *
 * This is the seam where the two dialects agree most: **both stream in blocks**, so
 * `content_block_stop` is forwarded as the item boundary rather than reconstructed — Anthropic
 * states exactly the fact a Responses item needs to be closed. `shared/responses-stream.ts` owns the
 * event vocabulary on the far side, as it does for every dialect translated into Responses, and what
 * lives here is only the Anthropic half of the reading. `thinking_delta` finally has somewhere to
 * go: the spec's table maps it to `response.reasoning_summary_text.delta`, where translating toward
 * openai-chat has to drop it.
 */

/** `created` is a caller-supplied value, never `Date.now()`: a translator holds no clock. */
export interface AnthropicToOpenAiResponsesStreamOptions extends ResponsesRecoveryOptions {
  /** Unix **seconds**, stamped as `created_at` on every restated response object. */
  readonly created: number
  /** Used until `message_start` names the upstream's own id, and if it never does. */
  readonly id?: string | undefined
  /** Used until `message_start` names the model. The client's requested name is the right value. */
  readonly model?: string | undefined
  /** The request id an error event this translator authors carries (`shared/stream-truncated.ts`). */
  readonly requestId?: string | undefined
}

export function anthropicToOpenAiResponsesStream(
  options: AnthropicToOpenAiResponsesStreamOptions,
): StreamTranslator {
  const emitter = createResponsesStreamEmitter(options)
  /** Tool blocks with no argument delta yet → the arguments their start stated (`startedArguments`). */
  const emptyTools = new Map<number, string>()
  let usage: AnthropicUsage | null = null
  /** A `message_delta` arrived: the upstream is ending the message, not cutting it. */
  let ending = false
  let unrecognized: string | null = null
  const watch = createTruncationWatch("openai-responses", options.requestId)

  function onMessageStart(out: SseEvent[], payload: unknown): void {
    const parsed = messageStartSchema.safeParse(payload)
    const message = parsed.success ? parsed.data.message : null
    // Identified before the stream opens, so `response.created` carries the upstream's own id: a
    // minted one would make the router's view and the client's view of one response disagree.
    emitter.identify(message?.id, message?.model)
    emitter.start(out)
    usage = parseAnthropicUsage(message?.usage)
  }

  function onBlockStart(out: SseEvent[], payload: unknown): void {
    const parsed = blockStartSchema.safeParse(payload)
    if (!parsed.success) return
    const { index, content_block: block } = parsed.data

    if (block.type === "tool_use") {
      // Keyed by Anthropic's own block index, which every delta for this call repeats.
      emptyTools.set(index, startedArguments(block.input))
      emitter.toolStart(out, index, { id: block.id, name: block.name })
      return
    }
    // A text block's `start` may already carry text. A `thinking` block's start carries none, and
    // anything a future model adds has no item to open until it says something.
    if (block.type === "text") emitter.text(out, block.text ?? "")
  }

  function onBlockDelta(out: SseEvent[], payload: unknown): void {
    const parsed = blockDeltaSchema.safeParse(payload)
    if (!parsed.success) return
    const { index, delta } = parsed.data

    if (delta.type === "text_delta") {
      emitter.text(out, delta.text ?? "")
      return
    }
    if (delta.type === "thinking_delta") {
      emitter.reasoning(out, delta.thinking ?? "")
      return
    }
    if (delta.type === "input_json_delta") {
      if ((delta.partial_json ?? "").length > 0) emptyTools.delete(index)
      emitter.toolArgs(out, index, delta.partial_json ?? "")
    }
  }

  /** A tool block that streamed no arguments closes with the ones its start stated, or `{}`. */
  function onBlockStop(out: SseEvent[], payload: unknown): void {
    const index = readBlockIndex(payload)
    if (index === undefined) return
    const stated = emptyTools.get(index)
    if (stated === undefined) return
    emptyTools.delete(index)
    emitter.toolArgs(out, index, stated)
  }

  /**
   * Anthropic sends "one or more" of these. The response completes with the one that states the stop
   * reason; one that states none waits for the next, or for the message to end ({@link end}).
   */
  function onMessageDelta(out: SseEvent[], payload: unknown): void {
    const parsed = messageDeltaSchema.safeParse(payload)
    if (!parsed.success) return
    ending = true
    usage = mergeUsage(usage, parseAnthropicUsage(parsed.data.usage))
    const stopReason = parsed.data.delta?.stop_reason
    if (stopReason != null) complete(out, stopReason)
  }

  /**
   * The terminal object: the status, the incompleteness reason, and the token counts.
   *
   * A count the upstream never sent stays null rather than becoming a zero
   * (`06-protocol-translation.md#usage-and-token-fields`), and the counts go through the openai-chat
   * shape so the Anthropic prompt arithmetic is stated in exactly one place.
   */
  function complete(out: SseEvent[], stopReason: string | null): void {
    const mapped = toOpenAiFinishReason(stopReason)
    unrecognized = mapped.unrecognized
    const completion = toResponsesCompletion(mapped.value)
    emitter.complete(out, {
      status: completion.status,
      incompleteReason: completion.incompleteReason,
      usage: usage === null ? null : openAiChatUsageToResponses(usageToOpenAiChat(usage)),
    })
  }

  /** The message is over. With no `message_delta` it was cut, and is never given a completion. */
  function end(): readonly SseEvent[] {
    if (!ending) return watch.end()
    const out: SseEvent[] = []
    complete(out, null)
    return out
  }

  return {
    push(frame) {
      if (emitter.isTerminated() || watch.truncated()) return NO_EVENTS
      const payload = frameJson(frame)
      const out: SseEvent[] = []

      switch (eventType(frame.event, payload)) {
        case "message_start":
          onMessageStart(out, payload)
          break
        case "content_block_start":
          onBlockStart(out, payload)
          break
        case "content_block_delta":
          onBlockDelta(out, payload)
          break
        case "content_block_stop":
          // Forwarded, not reconstructed: Anthropic states the boundary, and a Responses item needs
          // exactly that to close with its `done` events before the next one opens.
          onBlockStop(out, payload)
          emitter.closeItem(out)
          break
        case "message_delta":
          onMessageDelta(out, payload)
          break
        case "message_stop":
          // The upstream may keep the connection, or drop it: the client hears now, not at its end.
          return end()
        case "error":
          emitter.fail(out, payload)
          break
        default:
          // `ping`, and anything Anthropic adds after this was written.
          break
      }
      return watch.saw(out)
    },

    // Never a terminator: the Responses one *is* `response.completed`, already emitted the moment
    // the finish reason landed. A stream that ended before its `message_delta` was truncated, and is
    // told so (`shared/stream-truncated.ts`) rather than handed a completion that never happened.
    flush: () => (emitter.isTerminated() ? NO_EVENTS : end()),

    truncated: watch.truncated,
    unrecognizedStopReason: () => unrecognized,
    translationFailure: () => emitter.translationFailure(),
  }
}
