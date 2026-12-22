import type { SseEvent, TranslationContext, TranslationPair } from "../translate"
import { createSseParser, encodeSseEvent, truncatedStreamEvent } from "../translate"
import { clientHeaders } from "./egress/headers"
import type { RelayObserver } from "./relay"
import { type CostReport, stampUsageFrame, usageFrameIndex } from "./relay-cost"
import { pumpBody } from "./relay-pump"
import type { LastWords } from "./relay-stream-end"
import { UpstreamTruncatedError } from "./relay-terminal"
import { collected, guard, parsed, translatedBody } from "./relay-translate-body"
import { type HeldRefusalFacts, holdTranslated } from "./relay-translate-held"

/**
 * The relay for a translated response — a sibling of `relay.ts`, never a mode inside it.
 *
 * The passthrough relay stays byte-for-byte and schema-free (non-negotiable 10); this one is the
 * only place a response body is ever read, and it is separate so that no future edit to the
 * translation path can accidentally put a parser on the passthrough one.
 *
 * **Incremental, per emitted event.** An upstream chunk is parsed into whole SSE frames, each frame
 * is pushed through the translator, and everything it emitted is written immediately — the router
 * never waits for a complete upstream event before flushing what it already has, and never
 * accumulates content (`docs/idea/06-protocol-translation.md#performance-rules-hard-requirements-not-preferences`). A frame split
 * across two TCP reads is carried by the parser, not by a buffer here.
 *
 * **The observer sees the upstream's bytes, and the client's timing.** `onChunk` is handed the
 * bytes the upstream sent, because the `UsageRecord` stores the upstream's own token numbers rather
 * than the translated ones (`#usage-and-token-fields`); `onFirstByte` fires when the first
 * *translated* byte is on its way, because time-to-first-byte is a claim about what the client
 * experienced. Both fire **after** the enqueue, so observation can never sit between a byte and the
 * client, and an observer that throws degrades reporting rather than breaking the stream.
 *
 * **An upstream keepalive is forwarded, not swallowed.** A comment line (`: OPENROUTER PROCESSING`,
 * `: keep-alive`) is how a provider holds the connection open through a long time-to-first-token,
 * and it is exactly during that window that a proxy or a client idle timer would otherwise close a
 * socket that was fine. It goes out as a comment of its own — no dialect's client reads one as an
 * event — and it does not count as the first byte: time-to-first-byte is a claim about *content*,
 * and a keepalive is the upstream saying there is none yet.
 *
 * **And this relay emits one of its own, because translation can be silent while the upstream is
 * loud.** A dropped frame is a frame that produced no client event — `thinking` and
 * `redacted_thinking` deltas have no openai-chat counterpart and are documented as dropped
 * (`06-protocol-translation.md`). An extended-thinking model spends its opening minute emitting
 * nothing else, so the *upstream* stream is busy, the *translated* stream writes zero bytes, and
 * the client's connection sits idle through the whole thinking phase. Measured in-cluster,
 * 2026-09-06, one request against one account back to back: `/v1/chat/completions` got 210 bytes and
 * the socket closed under it at 11.9 s, while `/v1/messages` — the byte relay, no translation —
 * carried 20,469 bytes of the same answer and was still streaming at 22 s.
 *
 * That cost whole agent turns, and read as everything else: the teardown aborts the request, the
 * subprocess dies mid-thinking, and the renderer reports `sdk turn ended mid-answer`.
 *
 * So a chunk that produces nothing for the client still keeps the connection alive, if it has been
 * quiet long enough. It is a comment, so it cannot be mistaken for content in any dialect; it does
 * not count as the first byte, for the same reason a forwarded one does not; and it is bounded by a
 * cadence rather than sent per chunk, so a stream that is merely dropping a few frames pays
 * nothing.
 *
 * **The one frame that waits on observation is the final usage frame**, which states `usage.cost`
 * (`relay-cost.ts`) and so needs the upstream's counts first. Everything ahead of it in the chunk is
 * written before that read; no earlier chunk is touched, so time-to-first-token cannot move.
 *
 * A non-streaming body is read whole before it is converted. That is not a violation of the
 * streaming rule: there is no stream — the upstream sent one JSON object and the client is owed one
 * JSON object, and no byte is delayed that could have gone out earlier.
 */

/**
 * How long a translated stream may write nothing to the client while the upstream is still sending.
 *
 * The renderer's own SSE keep-alive is 15 s (`claude-sdk/render/idle-guard.ts`) and this is well
 * inside it deliberately: that one measures the *upstream* going quiet, which is a different
 * question from this one, and the two must not be tuned as though they were the same.
 */
export const DEFAULT_TRANSLATED_KEEPALIVE_MS = 5_000

export interface TranslatedRelayInput {
  readonly upstream: Response
  readonly signal?: AbortSignal
  readonly pair: TranslationPair
  readonly context: TranslationContext
  readonly observer?: RelayObserver
  /**
   * A stop reason this build does not define, reported once at the end of the response.
   *
   * A translator is pure and holds no logger, so the value is handed to the caller — which holds
   * the request id — to log. One line per provider change, none in steady state.
   */
  readonly onUnrecognizedStopReason?: (reason: string) => void
  /** Names the refusal a held, non-streamed translation answers with when it cannot convert. */
  readonly refusal?: HeldRefusalFacts
  /** The buffered-read ceiling for a body read whole (`relay-body-read.ts`). */
  readonly bufferedBodyMaxBytes?: number
  /** One upstream SSE frame's ceiling; past it the stream ends with the parser's typed error. */
  readonly maximumFrameLength?: number
  /** {@link DEFAULT_TRANSLATED_KEEPALIVE_MS}. Injected so a test drives it without waiting. */
  readonly keepaliveMs?: number
  /** Injected for the same reason. Defaults to the wall clock; nothing here reads one otherwise. */
  readonly now?: () => number
  /**
   * The upstream was made to stream (`ResponsesEgressRules.requireStream`) for a client that did
   * not ask to: its SSE is read whole and folded into the one body that client is owed. Never set
   * for a client that asked to stream — that one is forwarded event by event like any other.
   */
  readonly collectStream?: boolean
  /**
   * The driver declared this surface answers only as SSE, so its body is read as SSE whatever its
   * `content-type` says. The ChatGPT Codex backend answered HTTP 200 with an event stream and no
   * `content-type` at all (prod, 2026-10-04): keyed on the header, that stream went out raw — zero
   * client-dialect events to a streaming client, unconverted SSE to a non-streaming one.
   */
  readonly upstreamStreams?: boolean
  /** Ends a stream that breaks after its first byte (`relay-stream-end.ts`). */
  readonly lastWords?: LastWords
  /** States the attempt's cost on the response's usage. Absent, usage is left as translated. */
  readonly cost?: CostReport
}

const EVENT_STREAM = "text/event-stream"

export function relayTranslatedResponse(input: TranslatedRelayInput): Response {
  const { upstream, observer = {} } = input
  const headers = clientHeaders(upstream.headers)
  const init = { status: upstream.status, statusText: upstream.statusText, headers }

  if (upstream.body === null) {
    observer.onEnd?.(0)
    return new Response(null, init)
  }

  const streamed =
    input.upstreamStreams === true ||
    upstream.headers.get("content-type")?.includes(EVENT_STREAM) === true
  // Read whole before converting, so the status is held until the conversion decides (06.4).
  if (streamed && input.collectStream === true) {
    headers.set("content-type", "application/json")
    return holdTranslated(translatedBody(input, upstream.body, collected), init, input.refusal)
  }
  if (!streamed)
    return holdTranslated(translatedBody(input, upstream.body, parsed), init, input.refusal)
  // Said outright: the client's SDK decides how to read the body from this header, and the upstream
  // is not obliged to have sent one. One it did send (with its `charset`) is kept.
  if (upstream.headers.get("content-type")?.includes(EVENT_STREAM) !== true)
    headers.set("content-type", EVENT_STREAM)
  return new Response(translatedStream(input, upstream.body), init)
}

function translatedStream(
  input: TranslatedRelayInput,
  upstream: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const { observer = {} } = input
  // Collected per chunk and written ahead of that chunk's frames: a comment carries no data, so its
  // order relative to the frames beside it is immaterial, and nothing is held past the chunk.
  let comments: string[] = []
  const parser = createSseParser({
    onComment: (text) => void comments.push(text),
    ...(input.maximumFrameLength === undefined
      ? {}
      : { maximumFrameLength: input.maximumFrameLength }),
  })
  const translator = input.pair.stream(input.context)
  const encoder = new TextEncoder()

  let bytes = 0
  let contentWritten = false
  let settled = false

  const now = input.now ?? (() => Date.now())
  const keepaliveMs = input.keepaliveMs ?? DEFAULT_TRANSLATED_KEEPALIVE_MS
  /** When the client last had bytes. Seeded at the start, so the first quiet window is measured. */
  let lastWrite = now()

  /** Bytes that are not content: they keep the wire alive or end it, and are no first byte. */
  const aside = (controller: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    const chunk = encoder.encode(text)
    controller.enqueue(chunk)
    bytes += chunk.length
    guard(() => observer.onWireBytes?.(bytes))
    lastWrite = now()
  }

  const keepalive = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (comments.length === 0) return
    let out = ""
    for (const text of comments) out += `:${text}\n\n`
    comments = []
    aside(controller, out)
  }

  const write = (controller: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    if (text.length === 0) return
    const chunk = encoder.encode(text)
    // Enqueue first; the observer work below still precedes the reader's next microtask.
    controller.enqueue(chunk)
    lastWrite = now()
    const first = !contentWritten
    contentWritten = true
    bytes += chunk.length
    guard(() => observer.onWireBytes?.(bytes))
    if (first) guard(() => observer.onFirstByte?.())
  }

  /**
   * The upstream is sending and the client is getting nothing. Says so, in the one way that cannot
   * be read as content: an SSE comment carries no event and no data, only a byte.
   */
  const heartbeat = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (now() - lastWrite < keepaliveMs) return
    aside(controller, ":\n\n")
  }

  /** `observe` shows the upstream chunk to the observer; the usage frame needs that done first. */
  const emit = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    events: readonly SseEvent[],
    observe: () => void,
  ): void => {
    const { cost } = input
    const at = cost === undefined ? -1 : usageFrameIndex(cost.ingress, events)
    const frame = events[at]
    if (cost === undefined || frame === undefined) {
      write(controller, render(events))
      return
    }
    write(controller, render(events.slice(0, at)))
    observe()
    write(controller, render([stampUsageFrame(cost, frame), ...events.slice(at + 1)]))
  }

  const settle = (error: unknown): void => {
    if (settled) return
    settled = true
    const unrecognized = translator.unrecognizedStopReason()
    if (unrecognized !== null) guard(() => input.onUnrecognizedStopReason?.(unrecognized))
    if (error === undefined) guard(() => observer.onEnd?.(bytes))
    else guard(() => observer.onError?.(error, bytes))
  }
  /** Why the client was told this answer is not whole: settled at once, whatever the wire does next. */
  const fault = (): Error | null =>
    translator.translationFailure?.() ??
    (translator.truncated?.() === true ? new UpstreamTruncatedError() : null)

  return pumpBody(
    upstream,
    {
      chunk(chunk, controller) {
        const before = bytes
        const events: SseEvent[] = []
        for (const frame of parser.push(chunk)) events.push(...translator.push(frame))
        // A frame past its ceiling: the parser stops, and the stream ends with its typed error.
        const overflow = parser.failure()
        if (overflow !== null) throw overflow
        keepalive(controller)
        // Before the write, so a chunk that *does* produce output resets the clock through `write`
        // rather than sending a comment it did not need.
        if (events.length === 0) heartbeat(controller)
        let observed = false
        const observe = (): void => {
          if (observed) return
          observed = true
          // The upstream's own bytes, so token counting reads the numbers the provider stated.
          guard(() => observer.onChunk?.(chunk))
        }
        emit(controller, events, observe)
        observe()
        const failure = fault()
        if (failure !== null) settle(failure)
        return bytes !== before
      },
      end(controller) {
        // A frame the upstream never terminated is still a frame; the translator decides whether the
        // stream earned a terminator, and ends a truncated one with a single router error event.
        const trailing: SseEvent[] = []
        for (const frame of parser.flush()) trailing.push(...translator.push(frame))
        emit(controller, [...trailing, ...translator.flush()], () => {})
        const failure = fault()
        // Not one event for the client: a `200` over silence reads as an answer nobody can parse.
        const silent = !contentWritten && failure === null
        if (silent) {
          const { ingress } = input.pair
          aside(controller, render([truncatedStreamEvent(ingress, input.context.fallbackId)]))
        }
        settle(failure ?? (silent ? new UpstreamTruncatedError() : undefined))
      },
      failed: (error) => settle(error ?? new Error("response stream cancelled")),
      // A cancelled translated stream settles from its signal's reason, like every other relay: a
      // router-caused abort on this path records its own error class, not `client_cancelled`.
      cancelled: settle,
      ...(input.lastWords === undefined ? {} : { lastWords: input.lastWords }),
    },
    input.signal,
  )
}

function render(events: readonly SseEvent[]): string {
  let out = ""
  for (const event of events) out += encodeSseEvent(event)
  return out
}
