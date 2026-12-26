import type { Candidate } from "../routing"
import type { CandidateDropReason } from "./chain-drop-log"
import type { HealthStore } from "./health"
import { ADMITTED } from "./health-hung-models"
import { judgesModel } from "./hung-attempt"
import type { ServableCandidate } from "./plan"
import type { DispatchRuntime } from "./runtime"

/**
 * The half-open probe gate, as the failover chain sees it.
 *
 * `filter.ts` labels an account whose cooldown has expired a **probe** and the policies rank it
 * behind every healthy account — but a label is not a gate. Until this existed, "one request is
 * allowed through as a probe" was a sentence in the spec that nothing implemented: the reset
 * instant passing made the account eligible to every in-flight request simultaneously, so the
 * backlog that built up during a five-minute cooldown dispatched onto the recovering account all
 * at once, in the same millisecond, and rate-limited it again before it answered any of them.
 *
 * Three properties make it a gate rather than a queue:
 *
 * 1. **It is taken at attempt time, not at selection time.** A probe demoted to third place is
 *    usually never reached; taking its hold when it was merely *ordered* would park a recovering
 *    account behind requests that never touch it.
 * 2. **A refusal costs nothing.** The chain drops the candidate and walks on — no attempt spent, no
 *    `UsageRecord` written, no upstream contacted. Nothing happened to that account.
 * 3. **The hold is visible in the next snapshot.** Every request that selects *after* it was taken
 *    is dropped by the pure filter as `probe-in-flight` — a `429` carrying the hold's expiry, which
 *    is the honest answer for something a clock fixes in milliseconds.
 *
 * The operator's **Re-check now** joins the same gate rather than adding a path beside it:
 * `services/accounts/recheck.ts` clears the account's marks — the hold among them — so the next
 * request becomes the probe and the ones behind it wait for its verdict.
 */

export interface HalfOpenProbe {
  /** False when another request is already testing this account. Drop the candidate; do not queue. */
  readonly admitted: boolean
  /** Idempotent, and a no-op unless this caller actually took the hold. */
  release(): void
}

const NOTHING_TO_RELEASE = (): void => undefined
const NOT_A_PROBE: HalfOpenProbe = { admitted: true, release: NOTHING_TO_RELEASE }

/**
 * Asks the gate whether this attempt may proceed. A healthy candidate is admitted untouched — only
 * a half-open one is gated, and only it owes a {@link HalfOpenProbe.release}.
 */
export function admitHalfOpenProbe(
  health: Pick<HealthStore, "admitProbe" | "releaseProbe">,
  candidate: Candidate,
  now: Date,
): HalfOpenProbe {
  if (!candidate.halfOpen) return NOT_A_PROBE

  const accountId = candidate.account.id
  const admission = health.admitProbe(accountId, now)
  return {
    admitted: admission.admitted,
    release: admission.held
      ? () => health.releaseProbe(accountId, admission.token)
      : NOTHING_TO_RELEASE,
  }
}

/** Whether the chain may send this attempt, and if not, which gate said so. */
export type AttemptAdmission =
  | { readonly admitted: true; release(): void }
  | {
      readonly admitted: false
      readonly refusal: Extract<
        CandidateDropReason,
        "half-open-probe-in-flight" | "hung-model-held"
      >
    }

/**
 * The account's gate, then the model's: a pair that hung (`routing/hung-model.ts`) takes one request
 * once its hold lapsed, and a pair held since this request selected it is dropped here.
 */
export function admitAttempt(
  runtime: Pick<DispatchRuntime, "health" | "operation">,
  servable: Pick<ServableCandidate, "kind" | "candidate">,
  now: Date,
): AttemptAdmission {
  const { health } = runtime
  const { candidate } = servable
  const account = admitHalfOpenProbe(health, candidate, now)
  if (!account.admitted) return { admitted: false, refusal: "half-open-probe-in-flight" }
  const model = judgesModel(runtime, servable)
    ? health.admitHungModel(candidate.account.id, candidate.upstreamModel, now)
    : ADMITTED
  if (!model.admitted) {
    account.release()
    return { admitted: false, refusal: "hung-model-held" }
  }
  return {
    admitted: true,
    release() {
      model.release()
      account.release()
    },
  }
}
