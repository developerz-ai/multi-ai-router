import type { ModelRefusal } from "../routing"

/**
 * A throttled (account, model)'s learned requests-per-minute, and the hold that paces to it — pure,
 * beside `health-model-holds.ts`, which calls it.
 *
 * A free tier that limits one model per minute answers `429` once the minute is spent, often with no
 * `Retry-After` (prod 2026-11-28: one NVIDIA free key, 36% of `/v1/messages` answered `429`, the share
 * rising with the requests started in the minute before). The backoff hold alone fires again the
 * moment it lapses, so the next `429` is already due. A `429` after `n` successes in the trailing
 * minute says the vendor takes `n` a minute right now: the pair is paced to that, and the next request
 * waits for the oldest of those `n` to leave the minute instead of drawing a `429`.
 *
 * Learned only from a minute counted in full. Successes are recorded only while the pair has a throttle
 * entry, so for the entry's first minute (`countedFrom`) the count is a part of what the vendor took:
 * two `429`s 1.3 s apart after 85 served requests read as a pace of one and refused the pair for a
 * minute (#772). Until the minute is whole the backoff hold paces alone.
 *
 * Learned only from the vendor: no pace before a `429` that followed a success, and a `429` with none
 * in the minute teaches nothing (a soft throttle refuses some requests on an idle minute; pacing to
 * zero would refuse everything). Each step down of the hold (a run of successes) lifts the pace one,
 * so a vendor that raised its limit is found again, and the pace is forgotten with the hold's strikes.
 *
 * Memory: kept only on a pair that drew a `429` recently, and `servedAt` holds at most the minute's
 * successes, at most `pace` of them once one is learned.
 */

/** What "per minute" means. The unit of the rate learned, not a tunable. */
export const PACE_WINDOW_MS = 60_000

/** The fields of a {@link ModelRefusal} the pace is learned from and kept in. */
type PaceFields = Pick<ModelRefusal, "countedFrom" | "servedAt" | "pace">

/** The successes still inside the trailing minute at `nowMs`. */
function inWindow(servedAt: readonly number[] | undefined, nowMs: number): number[] {
  return (servedAt ?? []).filter((at) => at > nowMs - PACE_WINDOW_MS)
}

/**
 * The pace a `429` at `nowMs` teaches: the successes in the trailing minute, never above a pace
 * already learned (the vendor refused within it). A minute not yet counted in full teaches nothing.
 * `undefined`: nothing learned yet.
 */
export function learnedPace(prior: ModelRefusal | undefined, nowMs: number): number | undefined {
  const countedInFull =
    prior?.countedFrom !== undefined && prior.countedFrom <= nowMs - PACE_WINDOW_MS
  const served = inWindow(prior?.servedAt, nowMs).length
  if (!countedInFull || served === 0) return prior?.pace
  return Math.min(prior.pace ?? served, served)
}

/**
 * The pace fields a fresh hold carries over from `prior`, with this `429` learned in. The first hold
 * starts the count.
 */
export function paceCarried(prior: ModelRefusal | undefined, nowMs: number): PaceFields {
  const pace = learnedPace(prior, nowMs)
  const servedAt = inWindow(prior?.servedAt, nowMs)
  return {
    countedFrom: prior?.countedFrom ?? nowMs,
    ...(servedAt.length === 0 ? {} : { servedAt }),
    ...(pace === undefined ? {} : { pace }),
  }
}

/**
 * When a minute holding `pace` successes has room again: its oldest leaves the window. `undefined`:
 * no pace, or room now. Never cut to the request wait budget (`ROUTING_MODEL_THROTTLE_WAIT_MS`): a
 * request that cannot wait this long hears the `429` with its `Retry-After`, and a pair reopened
 * early draws the same vendor `429`.
 */
export function pacedUntil(fields: Pick<ModelRefusal, "servedAt" | "pace">): number | undefined {
  const { pace, servedAt = [] } = fields
  if (pace === undefined || servedAt.length < pace) return undefined
  const oldest = servedAt[servedAt.length - pace]
  return oldest === undefined ? undefined : oldest + PACE_WINDOW_MS
}

/**
 * One more success at `nowMs`: recorded, the pace lifted by one when the hold stepped down
 * (`stepped`), and the instant the pair may next be sent once the minute holds `pace` successes.
 */
export function paceServed(
  prior: ModelRefusal,
  nowMs: number,
  stepped: boolean,
): { readonly fields: Pick<ModelRefusal, "servedAt" | "pace">; readonly until?: number } {
  const pace = prior.pace === undefined ? undefined : prior.pace + (stepped ? 1 : 0)
  const window = [...inWindow(prior.servedAt, nowMs), nowMs]
  const servedAt = pace === undefined ? window : window.slice(-pace)
  const fields = { servedAt, ...(pace === undefined ? {} : { pace }) }
  const until = pacedUntil(fields)
  return until === undefined ? { fields } : { fields, until }
}
