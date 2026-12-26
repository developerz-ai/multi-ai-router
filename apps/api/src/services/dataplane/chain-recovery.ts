import { accountLevelReading, isModelLevelReading } from "../../providers"
import { type AttemptFailure, isGateFull } from "../routing"
import type { AttemptOutcome } from "./attempt"
import type { ChainContext } from "./chain"
import { breakerOptionsFor } from "./health"
import type { HealthObservation } from "./health-observation"
import { recordHungAttempt, unansweredBy } from "./hung-attempt"
import type { ServableCandidate } from "./plan"
import type { RecoveryAttempt } from "./recovery-access"

/**
 * Failure verdict precedes quota readings; a recovered account cannot erase billing exhaustion.
 * Returns how long the model hold this failure took has to run from `now`, `null` when it took none:
 * the chain may wait that out and ask the account again (`routing/failover-progress.ts`).
 */
export function recordChainFailure(
  ctx: ChainContext,
  servable: ServableCandidate,
  outcome: Extract<AttemptOutcome, { kind: "failure" }>,
  now: Date,
  observation: HealthObservation,
  recovery: RecoveryAttempt | undefined,
  applyQuota = true,
  retriedInPlace = false,
  startedAt = now,
): number | null {
  // SDK preparation can fail before the final start guard consumes any provider authority.
  if (recovery !== undefined && !recovery.started()) return null

  // A `client-error` or `model-unsupported` is the upstream judging the *request*, not the account
  // (`routing/breaker.ts` leaves the breaker untouched for both). A designated recovery probe that
  // draws one has proved the account is answering, so record the probe as succeeded and the account
  // as healthy — never as a failed probe. Prod 2026-10-13..15: qwen's quota had reopened, but eight
  // forced-tool `400`s over two days were each recorded a failed recovery, re-gating the account
  // ~30s and drawing a router-made `429` with an eligible account in scope, until a non-forced
  // request finally succeeded on 10-15 20:36.
  // The account refused this model by name: keep that model off it for a while (10.16).
  if (outcome.failure.kind === "model-unsupported")
    ctx.runtime.health.refuseModel(servable.account.id, servable.upstreamModel, now)
  if (outcome.failure.kind === "client-error" || outcome.failure.kind === "model-unsupported") {
    recovery?.finish("succeeded")
    ctx.runtime.health.recordSuccess(servable.account.id, observation)
    return null
  }

  // The provider's shared backend was busy: nothing about this account either way. No strike, no
  // limiter reading folded in (Go's overloaded `429` would otherwise cool the seat), and a
  // designated probe settles `uncertain` so its permit is not spent on someone else's outage.
  // The router's own gate was full (`account-full`, `router-full`): equally blameless, and the same
  // settlement. No strike, no limiter reading, and a designated probe's permit is not spent on it.
  if (outcome.failure.kind === "overloaded" || isGateFull(outcome.failure.kind)) {
    recovery?.finish("uncertain")
    return null
  }

  // A throttle on this model alone (OpenRouter's upstream-provider 429, any `:free` variant): hold
  // that model off this account until its reset and leave the account — and its limiter reading,
  // which would cool it — alone. Every other model on the account keeps serving (prod 2026-11-14).
  if (modelThrottle(servable, outcome.failure)) {
    ctx.runtime.health.throttleModel(
      servable.account.id,
      servable.upstreamModel,
      outcome.failure,
      now,
      breakerOptionsFor(servable.driver.authKind),
    )
    recovery?.finish("uncertain")
    const held = ctx.runtime.health.stateOf(servable.account.id).refusedModels
    const until = held?.get(servable.upstreamModel)?.until
    // One millisecond past the instant: a timer may fire a hair early, and a retry refused inside
    // the hold it waited for reads as a sibling of the first refusal (`throttleHeld`).
    return until === undefined ? null : Math.max(0, until.getTime() - now.getTime()) + 1
  }

  // No response byte for as long as anybody waited: this model's silence, and the account's others
  // may be answering. An account already on trial still owes its own verdict.
  const ending = outcome.silent === false ? null : unansweredBy(outcome.failure)
  const hung = recordHungAttempt(ctx, servable, ending, startedAt)
  if (hung && !(recovery?.designated ?? servable.candidate.halfOpen)) {
    recovery?.finish("uncertain")
    return null
  }

  ctx.runtime.health.recordFailure(
    servable.account.id,
    outcome.failure,
    now,
    {
      ...breakerOptionsFor(servable.driver.authKind),
      recoveryProbe: recovery?.designated ?? servable.candidate.halfOpen,
      retriedInPlace,
    },
    observation,
  )
  recovery?.finish("failed")
  if (applyQuota)
    ctx.runtime.health.applyRateLimit(
      servable.account.id,
      servable.kind === "sdk"
        ? outcome.rateLimit
        : accountLevelReading(outcome.rateLimit, {
            driver: servable.driver,
            upstreamModel: servable.upstreamModel,
            classification: outcome.classification,
          }),
      now,
      observation,
    )
  return null
}

/** A `429` about this model on this account alone, which the chain holds as a model throttle. */
export function modelThrottle(servable: ServableCandidate, failure: AttemptFailure): boolean {
  if (failure.kind !== "rate-limited") return false
  // The Agent-SDK transport states a model window per answer; it has no per-model rule of its own.
  if (servable.kind === "sdk") return failure.modelScoped === true
  return isModelLevelReading({
    driver: servable.driver,
    upstreamModel: servable.upstreamModel,
    classification: { modelScoped: failure.modelScoped === true },
  })
}
