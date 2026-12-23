import type { RateLimitSignal } from "../../providers"
import {
  type AttemptFailure,
  type BreakerOptions,
  DEFAULT_MAX_BACKOFF_MS,
  HEALTHY,
  type ModelRefusal,
  recordFailure,
} from "../routing"
import { boundedReportedReset, reportedResetSource } from "../routing/backoff"
import type { AccountHealthState, HealthStore } from "./health"
import type { HealthStoreOptions } from "./health-options"
import { PACE_WINDOW_MS, paceCarried, pacedUntil, paceServed } from "./model-pace"

/**
 * The per-(account, model) holds the health store keeps in `refusedModels` — pure, split from the
 * store by responsibility. Expired holds are dropped on every write, so the map is bounded by the
 * models an account is refusing *now*.
 */

/** The provider said it does not serve the name: held for `ttlMs` (10.16). */
export function refuseHeld(
  state: AccountHealthState,
  upstreamModel: string,
  now: Date,
  ttlMs: number,
  options: BreakerOptions = {},
): Map<string, ModelRefusal> {
  const kept = liveRefusals(state, now, options)
  kept.set(upstreamModel, { until: new Date(now.getTime() + ttlMs), reason: "unsupported" })
  return kept
}

/** Successes in a row on a throttled model that step its hold down one strike (`modelServed`). */
export const DEFAULT_MODEL_THROTTLE_SUCCESSES_PER_STEP = 3

/**
 * A throttle on this model alone, run through the breaker's own transition on a model-sized state:
 * one reported-reset rule, one ceiling, one backoff schedule — stepped by the strikes this model has
 * drawn. The account's own breaker is never touched.
 *
 * The strikes outlive the hold. A free tier that throttles softly answers `429` to a share of
 * requests and `200` to the rest, so its `429`s arrive seconds after the last hold lapsed; through
 * 2.82.1 a lapsed hold was dropped with its strikes and every `429` restarted the backoff at its
 * first step, which paced nothing (prod 2026-11-28, 36% of one NVIDIA key's requests). A strike is
 * now forgotten only by a run of successes ({@link servedHeld}) or a whole `maxBackoffMs` span past
 * the last hold's lapse; the hold length is what the model is paced to.
 */
export function throttleHeld(
  state: AccountHealthState,
  upstreamModel: string,
  failure: AttemptFailure,
  now: Date,
  options: BreakerOptions,
  maxHoldMs?: number,
): Map<string, ModelRefusal> {
  const kept = liveRefusals(state, now, options)
  const prior = kept.get(upstreamModel)
  const throttled = prior?.reason === "rate-limited"
  // One incident per hold: a sibling already in flight when it formed comes back `429` inside it and
  // steps nothing, unless it names a reset of its own (prod 2026-11-28: concurrent refusals walked
  // the holds to minutes and the router refused 241 of 756 requests on them).
  if (throttled && prior.until > now && boundedReportedReset(failure, now) === null) return kept
  const strikes = throttled ? (prior.strikes ?? 0) : 0
  // An estimated hold stays one a request can wait out (`ROUTING_MODEL_THROTTLE_WAIT_MS`); a
  // provider's own reset is bounded by its own ceiling, not this.
  const capped =
    maxHoldMs === undefined
      ? options
      : { ...options, maxBackoffMs: Math.min(options.maxBackoffMs ?? maxHoldMs, maxHoldMs) }
  const tripped = recordFailure(
    { ...HEALTHY, consecutiveFailures: strikes },
    { ...failure, kind: "rate-limited" },
    now,
    capped,
  )
  if (tripped.cooldownUntil === undefined) return kept
  // A hold still standing is never shortened by a later, shorter one (the breaker's own rule).
  const standing = prior !== undefined && prior.until.getTime() > tripped.cooldownUntil.getTime()
  const held = standing ? prior.until : tripped.cooldownUntil
  // The successes this minute took before the vendor refused: the pace (`model-pace.ts`). A minute
  // already full holds the pair until it has room, past the backoff step and the wait budget alike.
  const pace = paceCarried(throttled ? prior : undefined, now.getTime())
  const room = pacedUntil(pace)
  const paced = room !== undefined && room > held.getTime()
  // The label travels with the instant that wins.
  const resetSource = paced ? "estimated" : standing ? prior.resetSource : tripped.cooldownSource
  kept.set(upstreamModel, {
    until: paced ? new Date(room) : held,
    reason: "rate-limited",
    ...(resetSource === undefined ? {} : { resetSource }),
    strikes: tripped.consecutiveFailures,
    ...pace,
  })
  return kept
}

/**
 * The model served on this account: one more success in the run, and a full run of
 * `successesPerStep` steps the hold down one strike. A standing hold keeps its instant (a response
 * already in flight when the `429` landed says nothing about the next one), and a learned pace may
 * push it out until the minute has room (`model-pace.ts`). `null`: nothing to change.
 */
export function servedHeld(
  state: AccountHealthState,
  upstreamModel: string,
  now: Date,
  options: BreakerOptions,
  successesPerStep = DEFAULT_MODEL_THROTTLE_SUCCESSES_PER_STEP,
): Map<string, ModelRefusal> | null {
  const prior = state.refusedModels?.get(upstreamModel)
  if (prior === undefined || prior.reason !== "rate-limited") return null
  const kept = liveRefusals(state, now, options)
  if (!kept.has(upstreamModel)) return kept
  const served = (prior.served ?? 0) + 1
  const stepped = served >= successesPerStep
  const paced = paceServed(prior, now.getTime(), stepped)
  const { served: _run, ...rest } = prior
  const strikes = stepped ? Math.max(0, (prior.strikes ?? 0) - 1) : (prior.strikes ?? 0)
  const pacedUntil = paced.until !== undefined && paced.until > prior.until.getTime()
  // Kept at zero strikes too: the minute's successes are what the next `429` learns a pace from, and
  // the entry still lapses one `maxBackoffMs` span past its hold (`liveRefusals`).
  kept.set(upstreamModel, {
    ...rest,
    ...paced.fields,
    strikes,
    ...(stepped ? {} : { served }),
    ...(pacedUntil ? { until: new Date(paced.until ?? 0), resetSource: "estimated" } : {}),
  })
  return kept
}

/**
 * A served reply whose rate-limit headers say this model's limiter is spent (`remaining: 0`) and name
 * when it refills: hold the model to that instant before the next request draws the `429`. No strike
 * (nothing was refused) and a standing hold is never shortened. `null`: the reading named no reset,
 * and the router invents none.
 */
export function depletedHeld(
  state: AccountHealthState,
  upstreamModel: string,
  reading: Pick<RateLimitSignal, "limited" | "resetsAt" | "retryAfterSeconds">,
  now: Date,
  options: BreakerOptions,
): Map<string, ModelRefusal> | null {
  if (!reading.limited) return null
  const reset = boundedReportedReset(reading, now, options.maxReportedResetSeconds)
  if (reset === null || reset.at.getTime() <= now.getTime()) return null
  const kept = liveRefusals(state, now, options)
  const prior = kept.get(upstreamModel)
  const throttled = prior?.reason === "rate-limited" ? prior : undefined
  if (throttled !== undefined && throttled.until.getTime() >= reset.at.getTime()) return null
  kept.set(upstreamModel, {
    ...throttled,
    reason: "rate-limited",
    until: reset.at,
    resetSource: reportedResetSource(reset, undefined),
    strikes: throttled?.strikes ?? 0,
    countedFrom: throttled?.countedFrom ?? now.getTime(),
  })
  return kept
}

/**
 * The holds worth keeping: a refusal until it lapses, a throttle's strikes and pace for one
 * `maxBackoffMs` span (at least two pace windows) past its hold — the longest hold the schedule
 * issues — so the map stays bounded by the models an account refused or throttled recently.
 */
function liveRefusals(
  state: AccountHealthState,
  now: Date,
  options: BreakerOptions = {},
): Map<string, ModelRefusal> {
  // Never under two pace windows: one to count a minute in full, one for the `429` that learns from
  // it to land. A shorter `ROUTING_MAX_BACKOFF_MS` would drop the count before it is whole.
  const memoryMs = Math.max(options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS, 2 * PACE_WINDOW_MS)
  return new Map(
    [...(state.refusedModels ?? [])].filter(([, held]) =>
      held.reason === "rate-limited"
        ? held.until.getTime() + memoryMs > now.getTime()
        : held.until > now,
    ),
  )
}

/** The health store's per-model methods, over its own state accessors. */
export function modelHoldMethods(
  read: (accountId: string) => AccountHealthState,
  write: (accountId: string, patch: Partial<AccountHealthState>) => void,
  options: HealthStoreOptions,
  configured: BreakerOptions,
  breakerOptions: (caller?: BreakerOptions) => BreakerOptions,
): Pick<HealthStore, "refuseModel" | "throttleModel" | "modelServed" | "modelDepleted"> {
  return {
    refuseModel(accountId, upstreamModel, now) {
      const ttlMs = options.modelRefusalTtlMs
      if (ttlMs === undefined) return
      write(accountId, {
        refusedModels: refuseHeld(read(accountId), upstreamModel, now, ttlMs, configured),
      })
    },
    throttleModel(accountId, upstreamModel, failure, now, caller) {
      const state = read(accountId)
      write(accountId, {
        refusedModels: throttleHeld(
          state,
          upstreamModel,
          failure,
          now,
          breakerOptions(caller),
          options.modelThrottleMaxHoldMs,
        ),
      })
    },
    modelServed(accountId, upstreamModel, now) {
      const perStep = options.modelThrottleSuccessesPerStep
      const held = servedHeld(read(accountId), upstreamModel, now, configured, perStep)
      if (held !== null) write(accountId, { refusedModels: held })
    },
    modelDepleted(accountId, upstreamModel, reading, now) {
      const held = depletedHeld(read(accountId), upstreamModel, reading, now, configured)
      if (held !== null) write(accountId, { refusedModels: held })
    },
  }
}
