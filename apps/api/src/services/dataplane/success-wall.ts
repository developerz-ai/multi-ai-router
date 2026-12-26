import type { Dialect } from "@multi-ai-router/core"
import type { FailureClassification, ProviderDriver } from "../../providers"
import { createResponseFraming } from "../usage/response-framing"
import type { SilentHold } from "./silent-hold"
import {
  classifyPayload,
  errorBody,
  isPreamble,
  mediaType,
  NON_MODEL_PAGE,
  WALL_STATUS,
} from "./success-wall-classify"
import { createFrameMeter, observeInFrameOrder } from "./success-wall-meter"
import { type BodyReader, type ReadResult, replay } from "./success-wall-replay"
import { type DeadlineClock, SYSTEM_CLOCK } from "./upstream-deadline"

/**
 * A wall inside a `2xx`, read **before** the response is committed to the client.
 *
 * Some upstreams answer a wall with a success status: MiniMax a drained balance as `200` plus a
 * `base_resp` envelope, Anthropic-shaped streams an overload or a rate limit as `200` then
 * `event: error`, Codex `response.failed` after `response.created`. Relayed as a success, the
 * client got an error body under a `200`, the account was struck only once the relay settled, and
 * a healthy sibling was never asked. Until a byte reaches the client failover is still open, so the
 * front of the body is read here and a wall becomes the failure it is.
 *
 * **A streaming client is held too, but briefly.** Its status line waits for the first event that
 * decides, and no longer than `hold` (`UPSTREAM_STREAM_WALL_HOLD_MS`) once the upstream has said
 * anything: preamble frames past it are committed, so a reasoning upstream that thinks for minutes
 * cannot run a client's header timeout down. An upstream that has sent **no byte at all** is not
 * committed: there is nothing to relay, so holding costs the client nothing, and the upstream's own
 * idle clock ends the wait as a failed attempt that fails over (prod 2026-11-24: 29 of 35 NVIDIA
 * timeouts had sent zero bytes after their headers and were committed at 5 s, past any failover).
 * That wait is bounded across the chain (`silent-hold.ts`): spent, a silent upstream commits too.
 * A wall inside the hold fails over in the same call; a wall after it is in-stream, and a stream that breaks after content ends with the router's
 * own error event (`relay-stream-end.ts`). The server's idle clock is off while the handler runs
 * (`middleware/idleClock.ts`), so the hold never trips it.
 *
 * **What is read, and no more.** A stream is read to its first event that is not a preamble
 * (`message_start`, `response.created`, `response.in_progress` — they open a response and carry no
 * output; Codex answers a spent plan as `response.created` then `response.failed`). That event
 * decides: an error is a wall, anything else commits, and so does a keepalive comment. A JSON body
 * is read whole, because an envelope is only an envelope once complete. Either read stops at
 * `maxBytes` and commits: a wall is a small envelope, never a large one. Preamble frames that were
 * read past are not part of that bound — Codex echoes the request's instructions and tools in each
 * of them, so two of them outgrew 64 KiB before the `error` behind them arrived (prod v2.83.1: 130 of
 * 130 overloads committed as `200`). They are bounded on their own, by `preambleMaxBytes`
 * (`UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES`), so a stream of preamble alone cannot grow the peek
 * without end. The upstream's own clocks bound the wait — the caller hands in the watched response.
 *
 * **An upstream that ends inside the peek with nothing to decide on has not answered**: no byte, or a
 * stream of preamble alone. A reset there fails over, and so does a polite close: committing it handed
 * the client an empty `200` with a sibling standing by.
 *
 * **Nothing is changed.** A committed response replays the bytes read, then the rest, pulled on
 * demand: byte for byte, unbuffered past the peek (non-negotiable 10). It adds no time to first
 * token: the bytes held are bytes that precede it, and the first content event ends the hold.
 */

/**
 * Why a peek committed, for the operator's line: a deciding `event`, a keepalive `comment`, a frame
 * the framing could not read (`unreadable`), the `hold` expiring, the deciding event outgrowing
 * `maxBytes` (`cap`), or the preamble outgrowing its own bound (`preamble-cap`).
 */
export type PeekCommit = "event" | "comment" | "unreadable" | "hold" | "cap" | "preamble-cap"

export type SuccessPeek =
  | {
      readonly kind: "clear"
      readonly response: Response
      readonly commit: { readonly trigger: PeekCommit; readonly bytes: number }
    }
  /** The upstream ended its body with no answer in it, and nothing was relayed. */
  | { readonly kind: "unanswered" }
  | {
      readonly kind: "wall"
      readonly classification: FailureClassification
      /** The status a client is owed for this wall — never a `2xx`. */
      readonly status: number
      /** The error payload itself, as JSON: the envelope relayed when no router verdict outranks it. */
      readonly bodyText: string
    }

export interface SuccessPeekInput {
  readonly dialect: Dialect
  readonly driver: Pick<ProviderDriver, "classifyFailure" | "responseObservation">
  readonly maxBytes: number
  /**
   * The driver declared this surface answers only as SSE (`ResponsesEgressRules.requireStream`), so a
   * body with no `content-type` is read as one: Codex has sent exactly that (prod, 2026-10-04).
   */
  readonly streamOnly?: boolean
  /**
   * The bound on preamble frames read past before the deciding event; they do not count toward
   * `maxBytes`. Absent: they do, as for a body with no preamble to read past.
   */
  readonly preambleMaxBytes?: number
  /**
   * Ends the peek: the attempt's own deadline and the client, plus the router abandoning the
   * request at shutdown. The upstream body is cancelled and the reason thrown.
   */
  readonly signal?: AbortSignal
  /** The upstream sent a body byte: without one, headers and then nothing. */
  readonly onBody?: () => void
  /**
   * A streaming client's bound on the peek (`UPSTREAM_STREAM_WALL_HOLD_MS`). Expiry commits once a
   * byte was read: the bytes so far are replayed and the read still in flight is carried, never
   * dropped. With none read, the first chunk commits instead (or its wall decides). Absent
   * for a client that is not streaming, which sees nothing before the whole answer anyway.
   */
  readonly hold?: {
    readonly ms: number
    readonly clock?: DeadlineClock
    /** The request's shared bound on waiting past `ms` with no byte at all. Absent: unbounded. */
    readonly silence?: SilentHold
  }
}

const EVENT_STREAM = "text/event-stream"

const HELD = Symbol("held")

type Verdict =
  | { readonly commit: PeekCommit }
  | { readonly unanswered: true }
  | { readonly payload: unknown; readonly wall: FailureClassification }

export async function peekSuccess(
  response: Response,
  input: SuccessPeekInput,
): Promise<SuccessPeek> {
  if (response.body === null) return { kind: "unanswered" }
  if (mediaType(response.headers) === "text/html") {
    void response.body.cancel().catch(() => {})
    return { kind: "wall", ...NON_MODEL_PAGE }
  }
  const reader: BodyReader = response.body.getReader()
  const held: Uint8Array[] = []
  let verdict: Verdict | undefined
  let read = 0
  const declared = response.headers.get("content-type")
  const contentType = declared ?? (input.streamOnly === true ? EVENT_STREAM : null)
  const sse = contentType === EVENT_STREAM || mediaType(response.headers) === EVENT_STREAM
  /** One pass over each read: frame boundaries, the preamble bound, keepalive comments. */
  const meter = sse ? createFrameMeter(input.dialect) : undefined
  const framing = createResponseFraming({
    contentType,
    maximumBytes: input.maxBytes,
    payload(payload, event) {
      if (verdict !== undefined) return
      const wall = classifyPayload(input, response.headers, payload, event)
      if (wall !== null) verdict = { payload: errorBody(input.dialect, payload), wall }
      else if (!isPreamble(input.dialect, payload, event)) verdict = { commit: "event" }
    },
    done() {
      verdict ??= { unanswered: true }
    },
    unavailable() {
      verdict ??= { commit: "unreadable" }
    },
  })

  let ended = false
  /** A read the hold outlasted: the replay takes it first, so no chunk is lost. */
  let pending: Promise<ReadResult> | undefined
  let releaseHold = (): void => {}
  const { hold } = input
  const clock = hold?.clock ?? SYSTEM_CLOCK
  const heldFor = (ms: number) =>
    new Promise<typeof HELD>((resolve) => {
      releaseHold = clock.after(ms, () => resolve(HELD))
    })
  let holdExpired = hold === undefined ? undefined : heldFor(hold.ms)
  /** When the hold ran out with no byte read: from here the silence is charged to the request. */
  let silentSince: number | undefined
  try {
    while (verdict === undefined) {
      pending ??= reader.read()
      const next = await readOrAbort(
        holdExpired === undefined ? pending : Promise.race([pending, holdExpired]),
        input.signal,
      )
      if (next === HELD) {
        const left = hold?.silence?.remainingMs()
        if (read > 0 || silentSince !== undefined || left === 0) {
          verdict ??= { commit: "hold" }
          break
        }
        silentSince = clock.now()
        holdExpired = left === undefined ? undefined : heldFor(left)
        continue
      }
      pending = undefined
      if (next.done) {
        ended = true
        if (read > 0) framing.finish()
        verdict ??= { unanswered: true }
        break
      }
      held.push(next.value)
      read += next.value.byteLength
      if (read > 0) input.onBody?.()
      verdict = observeInFrameOrder(
        next.value,
        framing,
        meter,
        input.preambleMaxBytes,
        () => verdict,
        { commit: "preamble-cap" },
      )
      // A complete keepalive comment (`: OPENROUTER PROCESSING`) is what a client's idle timer runs
      // on. The meter reports it only once the whole frame has arrived, so its first byte cannot
      // commit before the overload behind it classifies.
      if (meter?.sawComment() === true) verdict ??= { commit: "comment" }
      const unresolved = meter?.pendingBytes() ?? 0
      const preamble =
        input.preambleMaxBytes === undefined
          ? 0
          : Math.max(0, (meter?.preambleBytes() ?? 0) - unresolved)
      // An unnamed frame may use either budget, but previously charged bytes cannot use it again.
      if (input.preambleMaxBytes !== undefined && read > input.maxBytes + input.preambleMaxBytes)
        verdict ??= { commit: "cap" }
      const chargedRead = input.preambleMaxBytes === undefined ? read : read - unresolved
      verdict ??= overCap(input, chargedRead, preamble)
      if (silentSince !== undefined) verdict ??= { commit: "hold" }
    }
  } catch (error) {
    // The upstream broke, a clock fired, or the request was abandoned inside the peek. Nothing was
    // relayed, so the attempt fails as a transport fault would and the chain decides what follows.
    void reader.cancel(error).catch(() => {})
    throw error
  } finally {
    releaseHold()
    if (silentSince !== undefined) hold?.silence?.spend(clock.now() - silentSince)
  }

  if (verdict === undefined || "unanswered" in verdict) {
    void reader.cancel().catch(() => {})
    return { kind: "unanswered" }
  }
  if ("wall" in verdict) {
    void reader.cancel().catch(() => {})
    return {
      kind: "wall",
      classification: verdict.wall,
      status: WALL_STATUS[verdict.wall.kind],
      bodyText: JSON.stringify(verdict.payload),
    }
  }
  return {
    kind: "clear",
    response: new Response(replay(held, pending, reader, ended), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    commit: { trigger: verdict.commit, bytes: read },
  }
}

/** Unresolved bytes are bounded by the combined budgets before this is called. */
function overCap(
  input: SuccessPeekInput,
  read: number,
  preamble: number | undefined,
): Verdict | undefined {
  if (read - (preamble ?? 0) > input.maxBytes) return { commit: "cap" }
  if (input.preambleMaxBytes !== undefined && (preamble ?? 0) > input.preambleMaxBytes)
    return { commit: "preamble-cap" }
  return undefined
}

function readOrAbort<T>(read: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return read
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    read.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}
