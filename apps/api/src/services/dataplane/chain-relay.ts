import { TranslationStreamError } from "../translate/shared/stream-error"
import { createResponseObserver, USAGE_SUCCESS, usageUnread } from "../usage"
import { RouterShutdownError } from "./active-requests"
import { UPSTREAM_INCOMPLETE } from "./attempt-failure"
import { logUnrecognizedStopReason } from "./attempt-log"
import { reasoningSealFor } from "./chain-body"
import { logRelaySettled } from "./chain-relay-log"
import type { AttemptRelay, SuccessClock } from "./chain-relay-types"
import { coerceForcedToolResponse } from "./forced-tool-coercion"
import { observingModelOutput } from "./model-output"
import { forcesUpstreamStream, type ServableCandidate } from "./plan"
import { withReasoningSeal } from "./reasoning-seal-context"
import { attemptCost, attemptRecord } from "./records"
import { relayResponse } from "./relay"
import { cancellationError } from "./relay-cancellation"
import { type CostReport, usageCostFields } from "./relay-cost"
import { costRequested, restampingPair } from "./relay-cost-optin"
import { createRelayHealth } from "./relay-health"
import { routerErrorEnding } from "./relay-stream-end"
import { createRelayTerminal, UpstreamTruncatedError } from "./relay-terminal"
import { relayTranslatedResponse } from "./relay-translate"
import { refusedStatus } from "./relay-translate-held"
import { streamCapSignal } from "./stream-cap"
import { classifyStatedError } from "./success-wall-classify"

export type { AttemptClock, AttemptRelay, SuccessClock } from "./chain-relay-types"

export function relaySuccess(
  ctx: AttemptRelay,
  servable: ServableCandidate,
  attempt: number,
  received: Response,
  at: SuccessClock,
): Response {
  const response =
    at.forcedTool === undefined
      ? received
      : coerceForcedToolResponse(
          received,
          at.forcedTool,
          (streamed) =>
            // Counted by line, never by content: how often a vendor ignores a forced tool.
            ctx.log?.info("forced tool answered in text; coerced to tool_use", {
              event: "forced_tool_coerced",
              accountId: servable.account.id,
              provider: servable.account.driver.provider,
              streamed,
            }),
          ctx.request?.signal,
          undefined,
          ctx.runtime.bufferedBodyMaxBytes,
        )
  const attribution = ctx.runtime.attribution(attempt, servable)
  const upstreamStreams = forcesUpstreamStream(servable)
  // Whether the body is SSE whatever its `content-type` says: the driver declares a surface that
  // answers only as a stream (Codex sends one with no `content-type` at all), translated or not.
  const sendsSse = servable.responsesEgress.requireStream
  const accountHealth = createRelayHealth(ctx, servable, at)
  let modelOutput = false
  // Usage is read off the upstream's frames; a forced stream is SSE whether or not it said so.
  const observedType = sendsSse ? "text/event-stream" : response.headers.get("content-type")
  const framesMidBody = observedType?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream"
  const descriptor = observingModelOutput(
    servable.dialect,
    servable.driver.responseObservation,
    () => {
      modelOutput = true
      accountHealth.firstOutput()
    },
  )
  const observation = createResponseObserver({
    dialect: servable.dialect,
    operation: ctx.runtime.operation,
    contentType: observedType,
    maximumObservationBytes: ctx.runtime.responseObservationMaxBytes ?? 65_536,
    descriptor,
    // The Agent-SDK transport words its own refusals and has no HTTP rules.
    ...(servable.kind === "http"
      ? {
          classifyError: (payload: unknown) =>
            classifyStatedError(servable, response.headers, payload),
        }
      : {}),
  })
  // Only inference has a completion to price, or an answer to judge whole.
  const priced = ctx.runtime.operation === "messages"
  const terminal = createRelayTerminal(priced ? { contentType: observedType } : undefined)
  const capSignal = (error: unknown) =>
    streamCapSignal(servable.driver.responseObservation, error, observation.terminal, {
      streamMs: ctx.runtime.clock.elapsed() - at.upstreamStarted,
      minMs: ctx.runtime.streamCapMinMs,
    })
  const clientStreams = ctx.translated?.clientStreams() === true
  /** The client has the upstream's own last event: nothing that ends the body after it is a fault. */
  const answered = () =>
    relayedBytes > 0 &&
    (observation.terminal === "completed" || observation.terminal === "explicit_incomplete")
  let firstByteAt: number | undefined
  let relayedBytes = 0
  let heard = false
  let settled = false
  /**
   * The settle that wins the abort race — registered at `:170`, before the relay exists, so the
   * relays' own cancellation callbacks are shadowed whenever the signal aborted first. Its whole
   * job is to classify: the reason is the cause, and filing anything but a genuine client abort as
   * a client cancellation would blame the client for a router-made abort.
   */
  const requestAborted = () =>
    settle(relayedBytes > 0, cancellationError(ctx.request?.signal.reason))
  const settle = (streamed: boolean, error?: unknown, eof = false): void => {
    if (settled) return
    settled = true
    at.onSettled?.()
    // What the translator made of the answer still counts; how the wire closed behind it does not.
    const unconverted =
      error instanceof TranslationStreamError || error instanceof UpstreamTruncatedError
    if (error !== undefined && (unconverted || !answered()))
      terminal.error(error, modelOutput, capSignal(error))
    const facts =
      eof || error instanceof TranslationStreamError ? observation.finish() : observation.snapshot()
    const verdict = terminal.finish(facts)
    ctx.request?.signal.removeEventListener("abort", requestAborted)
    const counts = facts.counts
    // A completion that never stated its usage is unknown, never free (`usage/usage-unread.ts`).
    const unread =
      verdict.outcome === USAGE_SUCCESS && ctx.runtime.operation === "messages"
        ? usageUnread(facts)
        : null
    ctx.runtime.health.endAttempt(servable.account.id, counts.tokensOut)
    try {
      accountHealth.settle(verdict, heard)
      // What the router's own probe asks next time: a chat model that answered here, on the evidence
      // that settles a recovery, never one whose stream only opened.
      if (priced && verdict.recovery === "succeeded" && verdict.failure === null)
        ctx.runtime.health.completionAnswered(servable.account.id, servable.upstreamModel)
      const upstreamMs = at.upstreamMs + (ctx.runtime.clock.elapsed() - at.upstreamStarted)
      ;(ctx.runtime.recordTerminal ?? ctx.runtime.record)(
        attemptRecord({
          ...attribution,
          // Counts are recorded only when the upstream stated a sample: on any outcome, an
          // unread response measured nothing, and its row says null rather than zero.
          tokens: facts.usageStated ? counts : undefined,
          reportedCost: facts.reportedCost ?? null,
          priced: ctx.runtime.operation !== "count-tokens",
          // An answer cut short with no usage stated was still generated: unknown, never free.
          usageRead:
            unread === null && (verdict.errorClass !== UPSTREAM_INCOMPLETE || facts.usageStated),
          timing: ctx.runtime.timing(at.startedAt, at.started, upstreamMs, firstByteAt),
          outcome: verdict.outcome,
          streamed,
          httpStatus: response.status,
          // A held translation the router could not convert was answered as its typed `502`.
          responseStatus:
            refusedStatus(error, streamed, servable.translation !== null && !clientStreams) ??
            response.status,
          errorClass: verdict.errorClass ?? unread,
        }),
      )
      // Last, so a logging fault cannot cost the breaker update or the usage row above.
      logRelaySettled(ctx, servable.account.id, {
        verdict,
        unread,
        facts,
        error,
        eventTypes: descriptor.eventTypes?.(),
      })
    } finally {
      try {
        at.releaseProbe?.()
      } finally {
        ctx.runtime.activeRequest?.release()
      }
    }
  }
  ctx.request?.signal.addEventListener("abort", requestAborted, { once: true })
  if (ctx.request?.signal.aborted) requestAborted()
  const lease = ctx.runtime.activeRequest
  lease?.setAbandon(() => settle(relayedBytes > 0, new RouterShutdownError()))
  if (lease?.signal.aborted) settle(false, new RouterShutdownError())
  const signals = [ctx.request?.signal, lease?.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  )
  const relaySignal = signals.length === 0 ? undefined : AbortSignal.any(signals)
  const observer = {
    onWireBytes: (bytes: number) => {
      relayedBytes = bytes
    },
    onFirstByte: () => {
      firstByteAt = ctx.runtime.clock.elapsed()
    },
    onChunk: (chunk: Uint8Array) => {
      heard = true
      observation.observe(chunk)
      // Only an SSE body completes a frame mid-body; a JSON one is read at `finish`. The live
      // getters say whether a verdict landed, so the snapshot is taken only then (02.2).
      if (
        framesMidBody &&
        (observation.failure !== null ||
          observation.terminal === "explicit_error" ||
          observation.terminal === "explicit_incomplete")
      )
        terminal.observe(observation.snapshot())
    },
    onEnd: (bytes: number) => settle(bytes > 0, undefined, true),
    onError: (error: unknown, bytes: number) => settle(bytes > 0, error),
  }
  // A same-dialect HTTP relay is the upstream's bytes (non-negotiable 10): restamped only on the
  // caller's opt-in. An Agent-SDK turn with no conversion pair is not — the SDK renderer wrote
  // every byte of it (docs/idea/11-anthropic-agent-sdk.md §6) — so it states its cost like any
  // other response the router writes.
  const restamp =
    servable.translation === null &&
    priced &&
    (servable.kind === "sdk" || (ctx.request !== undefined && costRequested(ctx.request.headers)))
  // A client stream that breaks after its first byte ends with the router's error event, unless the
  // answer was already whole: an error behind `message_stop` would fail a turn that succeeded.
  const brokenEnding = routerErrorEnding(
    ctx.runtime.ingressDialect,
    {
      requestId: ctx.runtime.requestId ?? null,
      attempt: attribution.attempt,
      accountId: servable.account.id,
      provider: servable.account.driver.provider,
    },
    ctx.request?.signal,
  )
  const lastWords = (error: unknown) => (answered() ? new Uint8Array() : brokenEnding(error))
  if (servable.translation === null && !restamp)
    return relayResponse(
      response,
      observer,
      relaySignal,
      sendsSse || response.headers.get("content-type")?.includes("text/event-stream") === true
        ? lastWords
        : undefined,
    )
  const cost: CostReport = {
    ingress: ctx.runtime.ingressDialect,
    fields: (whole) => {
      // A JSON body's usage reads only at its end, and `whole` says the end has been observed.
      const facts = whole ? observation.finish() : observation.snapshot()
      const reportedCost = facts.reportedCost ?? null
      return usageCostFields(
        facts,
        attemptCost({ ...attribution, tokens: facts.counts, reportedCost }),
      )
    },
  }
  return relayTranslatedResponse({
    lastWords,
    upstream: response,
    refusal: {
      ingress: ctx.runtime.ingressDialect,
      requestId: ctx.runtime.requestId ?? null,
      accountId: servable.account.id,
      provider: servable.account.driver.provider,
      attempt: attribution.attempt,
    },
    pair: servable.translation ?? restampingPair(servable.dialect),
    // The same account's seal the request was converted under, so reasoning this upstream issues
    // is sealed to it and only it.
    context: withReasoningSeal(
      {
        ...ctx.translation,
        includeUsage: ctx.translated?.includeUsage() === true,
        structuredOutput: ctx.translated?.structuredOutput() === true && at.nativeOutput !== true,
      },
      reasoningSealFor(ctx, servable),
    ),
    // Only for a client that did not ask to stream; one that did is forwarded event by event. A
    // restamped passthrough keeps the upstream's framing, so it is never collected.
    collectStream:
      servable.translation !== null && upstreamStreams && ctx.translated?.clientStreams() !== true,
    upstreamStreams: sendsSse,
    ...(ctx.runtime.bufferedBodyMaxBytes === undefined
      ? {}
      : { bufferedBodyMaxBytes: ctx.runtime.bufferedBodyMaxBytes }),
    ...(ctx.runtime.translationFrameMaxBytes === undefined
      ? {}
      : { maximumFrameLength: ctx.runtime.translationFrameMaxBytes }),
    ...(priced ? { cost } : {}),
    observer,
    ...(relaySignal === undefined ? {} : { signal: relaySignal }),
    onUnrecognizedStopReason: (reason) =>
      logUnrecognizedStopReason(
        ctx.log,
        servable.account.id,
        servable.account.driver.provider,
        reason,
      ),
  })
}
