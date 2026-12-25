import type { RateLimitSignal } from "../../providers"
import {
  type AttemptFailure,
  type FailoverProgress,
  noteGateFull,
  noteModelThrottle,
  noteOverload,
  noteProviderScoped,
  noteRequestAttributable,
} from "../routing"
import { boundedReportedReset } from "../routing/backoff"
import type { UsageRecord } from "../usage"
import type { AttemptOutcome, UpstreamError } from "./attempt"
import { logAttemptFailure } from "./attempt-log"
import type { ChainContext } from "./chain"
import { answeredFailure, type ChainFailure, foldChainFailure } from "./chain-error"
import { priceCeilingFailure } from "./chain-price-ceiling"
import { modelThrottle } from "./chain-recovery"
import type { AttemptClock, AttemptRelay } from "./chain-relay"
import { DEFAULT_LOG_REASON_MAX_CHARS } from "./dispatcher-config"
import type { ServableCandidate } from "./plan"
import { attemptRecord, failureOutcome } from "./records"
import { HOOK_SIGNAL } from "./relay-terminal"

/**
 * What one failed attempt teaches the planner about the rest of this chain. `throttleDelayMs`: how
 * long the model hold the attempt took has to run (`chain-recovery.ts`), `null` when it took none.
 */
export function noteFailure(
  progress: FailoverProgress,
  servable: ServableCandidate,
  failure: AttemptFailure,
  throttleDelayMs: number | null = null,
): FailoverProgress {
  const { account } = servable
  const attributed = noteRequestAttributable(progress, failure)
  const scoped = noteProviderScoped(attributed, account.driver.provider, failure)
  const gated = noteGateFull(scoped, account.driver.provider, failure)
  const overload = noteOverload(gated, account.id, failure.kind)
  return noteModelThrottle(overload, account.id, throttleDelayMs)
}

/**
 * The row's `error_class` when the provider refused the model by its name. One word whatever the
 * provider's own signal, because model discovery reads it back (`services/models/discovery.ts`).
 */
export const MODEL_REFUSED_CLASS = "model_unsupported"

/** Keep recognized request refusals distinct from generic status-only upstream errors. */
function refusalClass(outcome: Extract<AttemptOutcome, { kind: "failure" }>): string | null {
  const signal =
    outcome.failure.requestAttributable === true
      ? (outcome.classification?.signal ?? outcome.upstreamSignal)
      : outcome.classification?.providerScoped === true
        ? outcome.classification.signal
        : undefined
  if (signal !== undefined && HOOK_SIGNAL.test(signal)) return signal
  return outcome.failure.kind === "model-unsupported" ? MODEL_REFUSED_CLASS : null
}

/** Preserve the most actionable provider verdict while recording every failed attempt. */
export function finishFailedAttempt(
  ctx: ChainContext,
  servable: ServableCandidate,
  attempt: number,
  outcome: Extract<AttemptOutcome, { kind: "failure" }>,
  at: AttemptClock,
  held: ChainFailure | null,
): ChainFailure | null {
  const { runtime } = ctx
  const winner = recordAttemptFailure(
    ctx,
    servable,
    attempt,
    outcome.failure,
    outcome.upstream,
    at,
    outcome.errorClass ?? refusalClass(outcome),
    outcome.answeredStatus ?? outcome.upstream?.status ?? null,
  )
  logAttemptFailure(
    ctx.log,
    servable.account.id,
    winner.attempt,
    outcome,
    ctx.reasonMaxChars ?? DEFAULT_LOG_REASON_MAX_CHARS,
  )
  const now = runtime.clock.now()
  // The same verified, fresh spend_limit reset the breaker already used to cool this refusal, asked
  // of this refusal: one that names the key's cap borrows from a near-spent cap, one that names
  // nothing only from a fully spent one (`routing/plan-reset.ts`, `keyCapResetFor`). Read once;
  // absent evidence yields null and leaves the client's credits-exhausted answer untouched.
  const keyCapResetsAt = runtime.health.keyCapResetAt(servable.account.id, now, outcome.failure)
  // The classification's own reading outranks the attempt's in `toRouterError`; both get the one
  // the router itself acts on.
  const reading = heldReading(ctx, servable, outcome, now)
  const classification =
    outcome.classification === null ? null : { ...outcome.classification, rateLimit: reading }
  const failure = answeredFailure(
    classification,
    outcome.upstream,
    servable.translation === null ? null : runtime.ingressDialect,
    {
      rateLimit: reading,
      now,
      ...(keyCapResetsAt === undefined || keyCapResetsAt === null ? {} : { keyCapResetsAt }),
      ...(runtime.unknownResetRetryAfterSeconds === undefined
        ? {}
        : { unknownResetRetryAfterSeconds: runtime.unknownResetRetryAfterSeconds }),
      clientMessage: outcome.failure.message,
      failureKind: outcome.failure.kind,
      ...(outcome.verdict === undefined ? {} : { verdict: outcome.verdict }),
    },
  )
  const answered = priceCeilingFailure(
    failure,
    outcome.classification,
    ctx.runtime.priceCeiling,
    servable.upstreamModel,
  )
  return foldChainFailure(held, answered === null ? null : { ...answered, winner })
}

/**
 * The reading the client's `Retry-After` is derived from: the wait the router itself takes. A reset
 * past `ROUTING_MAX_REPORTED_RESET_SECONDS` is cut to it, as the hold is (`routing/backoff.ts`), and a
 * model throttle that named no reset took a hold the router knows (its backoff step, or a learned
 * pace's full minute, `model-pace.ts`): that instant is when the model serves again. Both are ours,
 * so `estimated`. Without the second the client heard the generic unknown-reset wait (30 s) and came
 * back while the pair was still held, drawing the router's own `429`.
 */
function heldReading(
  ctx: ChainContext,
  servable: ServableCandidate,
  outcome: Extract<AttemptOutcome, { kind: "failure" }>,
  now: Date,
): RateLimitSignal | null {
  const reading = outcome.classification?.rateLimit ?? outcome.rateLimit
  const reported = boundedReportedReset(reading ?? {}, now, ctx.runtime.maxReportedResetSeconds)
  if (reading !== null && reported?.clamped === true)
    return {
      ...reading,
      resetsAt: reported.at,
      retryAfterSeconds: (reported.at.getTime() - now.getTime()) / 1000,
      resetSource: "estimated",
    }
  if (!modelThrottle(servable, outcome.failure)) return reading
  if (reading?.resetsAt !== undefined || reading?.retryAfterSeconds !== undefined) return reading
  const held = ctx.runtime.health.stateOf(servable.account.id).refusedModels
  const until = held?.get(servable.upstreamModel)?.until
  if (until === undefined || until.getTime() <= now.getTime()) return reading
  return {
    ...(reading ?? { limited: true, windows: [] }),
    resetsAt: until,
    resetSource: "estimated",
  }
}

export function recordAttemptFailure(
  ctx: AttemptRelay,
  servable: ServableCandidate,
  attempt: number,
  failure: AttemptFailure,
  upstream: UpstreamError | null,
  at: AttemptClock,
  errorClass: string | null = null,
  /** The upstream's own status; differs from `upstream.status` only for a wall read out of a 2xx. */
  httpStatus: number | null = upstream?.status ?? null,
): UsageRecord {
  const event = attemptRecord({
    ...ctx.runtime.attribution(attempt, servable),
    // Same rule on the way down: a count that never landed is no more priceable than one that did.
    priced: ctx.runtime.operation !== "count-tokens",
    timing: ctx.runtime.timing(at.startedAt, at.started, at.upstreamMs),
    outcome: failureOutcome(failure.kind),
    streamed: false,
    httpStatus,
    errorClass,
  })
  ctx.runtime.record(event)
  return event
}
