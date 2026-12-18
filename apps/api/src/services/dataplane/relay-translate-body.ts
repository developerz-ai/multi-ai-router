import type { Dialect } from "@multi-ai-router/core"
import { collectResponsesStream } from "../translate"
import { TranslationStreamError } from "../translate/shared/stream-error"
import { readRelayBody } from "./relay-body-read"
import { observeCancellation, relayCancellationError } from "./relay-cancellation"
import { stampUsageBody } from "./relay-cost"
import type { TranslatedRelayInput } from "./relay-translate"

/**
 * The translated relay's whole-body half: one upstream object in, one client object out. Split from
 * `relay-translate.ts` so the streaming half reads on its own. Both readers below end here — a JSON
 * body, and a Responses stream an upstream was made to send for a client that did not ask for one.
 */

/** Reporting must never break traffic, and an observer belongs to whoever passed it in. */
export function guard(report: () => void): void {
  try {
    report()
  } catch {
    // A broken observer degrades reporting for this request. It does not break the response.
  }
}

const UNREADABLE = Symbol("unreadable")

/** A JSON body, or `UNREADABLE` when the upstream sent something that is not JSON. */
export function parsed(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8").decode(raw))
  } catch {
    return UNREADABLE
  }
}

/** A whole Responses SSE stream folded into its final object, or `UNREADABLE` when truncated. */
export function collected(raw: Uint8Array): unknown {
  return collectResponsesStream(raw) ?? UNREADABLE
}

/**
 * The non-streaming path: read the upstream object, convert it, write one body. `read` is
 * {@link parsed} for a JSON upstream, or {@link collected} for a forced Responses stream.
 *
 * A body that is not JSON at all is relayed unchanged. The upstream answered with a success status
 * and something we cannot read, and rebuilding that into an empty-but-well-formed completion would
 * report a result nobody produced — the honest answer is the bytes it actually sent.
 */
export function translatedBody(
  input: TranslatedRelayInput,
  upstream: ReadableStream<Uint8Array>,
  read: (raw: Uint8Array) => unknown,
): ReadableStream<Uint8Array> {
  const { observer = {} } = input
  let settled = false
  const fail = (error: unknown) => {
    if (settled) return
    settled = true
    guard(() => observer.onError?.(error, 0))
  }
  const cancelled = new AbortController()
  const signal =
    input.signal === undefined
      ? cancelled.signal
      : AbortSignal.any([input.signal, cancelled.signal])
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let raw: Uint8Array
      try {
        raw = await readRelayBody(upstream, signal, input.bufferedBodyMaxBytes)
      } catch (error) {
        controller.error(error)
        fail(error)
        return
      }

      guard(() => observer.onChunk?.(raw))
      const source = read(raw)
      if (source === UNREADABLE && read === collected) {
        // A forced stream that never reached its final event: there is no answer to convert, and
        // half of one would be a result nobody produced. Fails honestly; nothing was written.
        const error = new TranslationStreamError(
          "translation_protocol_error",
          "upstream stream ended before its final response event",
        )
        controller.error(error)
        fail(error)
        return
      }
      const converted =
        source === UNREADABLE
          ? raw
          : input.pair.ingress === input.pair.egress || answers(input.pair.egress, source)
            ? translate(input, source)
            : notAnAnswer(input.pair.egress)
      // A response the translator could not convert faithfully (undecodable tool arguments, 06.4)
      // fails honestly: nothing was written, so the client gets the typed error, not a body.
      if (converted instanceof TranslationStreamError) {
        controller.error(converted)
        fail(converted)
        return
      }
      const chunk = converted

      controller.enqueue(chunk)
      guard(() => observer.onWireBytes?.(chunk.length))
      controller.close()
      guard(() => observer.onFirstByte?.())
      settled = true
      guard(() => observer.onEnd?.(chunk.length))
    },
  })
  return observeCancellation(body, () => {
    // Same decision as every other relay: the reason decides. A router-caused abort of a collected
    // body records its own class; only a real `AbortError` reads as a client cancel. The internal
    // controller is aborted with that classified error so the in-flight upstream read stops with
    // the true reason rather than a fabricated client cancel.
    const error = relayCancellationError(input.signal)
    fail(error)
    cancelled.abort(error)
  })
}

/**
 * The container each dialect puts its answer in. A translator is lenient by design and reads what is
 * there, so a body without it — a health envelope, a status object — would be folded into a
 * well-formed empty completion that nobody produced (slice 17 stream sweep). Its contents may be
 * empty; its absence is what says the body is not an answer.
 */
const ANSWER_CONTAINER: Readonly<Record<Dialect, string>> = {
  anthropic: "content",
  "openai-chat": "choices",
  "openai-responses": "output",
}

/** A same-dialect body here is only restamped (`relay-cost.ts`), never converted: not checked. */
function answers(dialect: Dialect, body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as Record<string, unknown>)[ANSWER_CONTAINER[dialect]])
  )
}

function notAnAnswer(dialect: Dialect): TranslationStreamError {
  return new TranslationStreamError(
    "translation_protocol_error",
    `The upstream answered 200 with a JSON body that is not a ${dialect} response (no \`${ANSWER_CONTAINER[dialect]}\` array); there is no answer to convert`,
  )
}

function translate(
  input: TranslatedRelayInput,
  source: unknown,
): Uint8Array | TranslationStreamError {
  const translated = input.pair.response(source, input.context)
  if (translated.translationFailure !== undefined) return translated.translationFailure
  const unrecognized = translated.unrecognizedStopReason
  if (unrecognized !== null) guard(() => input.onUnrecognizedStopReason?.(unrecognized))
  const body =
    input.cost === undefined ? translated.body : stampUsageBody(input.cost, translated.body)
  return new TextEncoder().encode(JSON.stringify(body))
}
