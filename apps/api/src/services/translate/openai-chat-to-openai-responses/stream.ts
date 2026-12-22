import { readOpenAiChatReasoning } from "../shared/openai-chat-reasoning"
import { createOpenAiChatToolCallReader } from "../shared/openai-chat-tool-calls"
import { createOpenAiChatAnswerReader, openAiChatChunkSchema } from "../shared/openai-chat-wire"
import { openAiChatFailure } from "../shared/response-error"
import type { ResponsesRecoveryOptions } from "../shared/responses-snapshot-recovery"
import { createResponsesStreamEmitter } from "../shared/responses-stream"
import { readOpenAiFinishReason, toResponsesCompletion } from "../shared/stop-reason"
import { createTruncationWatch } from "../shared/stream-truncated"
import type { OpenAiChatUsage } from "../shared/usage"
import { openAiChatUsageToResponses, parseOpenAiChatUsage } from "../shared/usage"
import type { SseEvent, StreamTranslator } from "../sse/emit"
import { NO_EVENTS } from "../sse/emit"
import { frameJson, type SseFrame } from "../sse/parse"

/**
 * A `chat.completion.chunk` stream → openai-responses SSE events.
 *
 * The item structure Responses requires is invented by `shared/responses-stream.ts`, which owns the
 * event order for every dialect translated into it. What lives here is the openai-chat half of the
 * reading, and it is the same structural problem the anthropic sibling documents: openai-chat has no
 * item concept at all — text arrives as `delta.content`, calls as `delta.tool_calls[]` keyed by an
 * index that counts only calls, with no start, no stop, and no ordering between the two — so item
 * boundaries are **invented**: one open item at a time, closed the moment the content switches kind.
 * That index an upstream may revisit, or omit entirely; `shared/openai-chat-tool-calls.ts` owns the
 * keying that survives both.
 *
 * **The terminal event waits for the end of the stream, and only the terminal event.** openai-chat
 * puts `finish_reason` on one chunk and — with `stream_options.include_usage` — the token counts on
 * a *later* chunk carrying no choices at all, so `response.completed` cannot be emitted the instant
 * a finish reason lands without reporting a response with no tokens. Content deltas are never held:
 * every one leaves as it arrives.
 *
 * **This is the direction a reasoning model's thinking survives.** DeepSeek-R1, QwQ, GLM and every
 * other reasoning model reached over openai-chat stream their thinking beside the answer, under a
 * name OpenAI never published; `shared/openai-chat-reasoning.ts` owns which names those are, and
 * Responses has an item type waiting for the text. Toward `anthropic` the same deltas are dropped,
 * because a `thinking` block a client can replay needs a `signature` this router cannot produce.
 */

export interface OpenAiChatToOpenAiResponsesStreamOptions extends ResponsesRecoveryOptions {
  /** Unix **seconds**, stamped as `created_at`. Supplied by the caller: a translator holds no clock. */
  readonly created: number
  /** Used until a chunk names the upstream's own id, and if none ever does. */
  readonly id?: string | undefined
  /** Used until a chunk names the model. The client's requested name is the right value. */
  readonly model?: string | undefined
  /** The request id an error event this translator authors carries (`shared/stream-truncated.ts`). */
  readonly requestId?: string | undefined
}

const DONE_SENTINEL = "[DONE]"

export function openAiChatToOpenAiResponsesStream(
  options: OpenAiChatToOpenAiResponsesStreamOptions,
): StreamTranslator {
  const emitter = createResponsesStreamEmitter(options)
  const toolCalls = createOpenAiChatToolCallReader()
  const answer = createOpenAiChatAnswerReader()
  let hasToolCalls = false
  let finishReason: string | null = null
  let usage: OpenAiChatUsage | null = null
  let unrecognized: string | null = null
  const watch = createTruncationWatch("openai-responses", options.requestId)

  function terminate(out: SseEvent[]): void {
    const mapped = readOpenAiFinishReason(finishReason)
    unrecognized = mapped.unrecognized ?? unrecognized
    emitter.complete(out, {
      ...toResponsesCompletion(mapped.value),
      usage: usage === null ? null : openAiChatUsageToResponses(usage),
    })
  }

  function translate(frame: SseFrame): readonly SseEvent[] {
    const out: SseEvent[] = []
    if (frame.data === DONE_SENTINEL) {
      terminate(out)
      return out
    }

    const payload = frameJson(frame)
    if (payload === null || typeof payload !== "object") return NO_EVENTS
    const failed = openAiChatFailure(payload as Record<string, unknown>)
    if (failed !== null) {
      emitter.fail(out, failed)
      return out
    }

    const parsed = openAiChatChunkSchema.safeParse(payload)
    if (!parsed.success) return NO_EVENTS
    emitter.identify(parsed.data.id, parsed.data.model)
    usage = parseOpenAiChatUsage(parsed.data.usage) ?? usage

    // `n > 1` is refused at request time, so the one choice a translated stream can carry is the
    // first; an upstream that answers with more anyway has its extras dropped, not interleaved.
    const choice = (parsed.data.choices ?? []).find((entry) => (entry.index ?? 0) === 0)
    if (choice === undefined) return out

    emitter.start(out)
    // Before the text, which is the order a reasoning model produces the two in and the order
    // Responses states its items: an upstream that thinks out loud has already finished doing so
    // by the time it starts answering.
    emitter.reasoning(out, readOpenAiChatReasoning(choice.delta))
    emitter.text(out, answer(choice.delta))
    for (const call of choice.delta?.tool_calls ?? []) {
      hasToolCalls = true
      const key = toolCalls.key(call)
      emitter.toolStart(out, key, { id: call.id, name: call.function?.name })
      emitter.toolArgs(out, key, call.function?.arguments ?? "")
    }
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      finishReason = choice.finish_reason
      // Keep tool items addressable until termination; text-only items can close promptly.
      if (!hasToolCalls) emitter.closeItem(out)
    }
    return out
  }

  return {
    push: (frame) =>
      emitter.isTerminated() || watch.truncated() ? NO_EVENTS : watch.saw(translate(frame)),

    flush() {
      if (emitter.isTerminated()) return NO_EVENTS
      // A stream that ended without a finish reason was truncated. Synthesizing `response.completed`
      // for it would report a response that never happened; it is told so instead.
      if (finishReason === null) return watch.end()
      const out: SseEvent[] = []
      terminate(out)
      return out
    },

    truncated: watch.truncated,
    unrecognizedStopReason: () => unrecognized,
    translationFailure: () => emitter.translationFailure(),
  }
}
