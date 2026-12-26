import { backoffMs } from "./backoff"

/**
 * One (account, model) that takes requests and never answers them, as pure state transitions over an
 * injected clock. The store that keeps it: `dataplane/health-hung-models.ts`.
 *
 * | State | Exit |
 * |---|---|
 * | struck, under `threshold` | an answer |
 * | held until an instant | the instant passes |
 * | past it | one request probes. An answer forgets the pair; another hang holds it twice as long |
 *
 * Kept on the pair and never on the account: a host that queues one popular model for minutes answers
 * its others at once (prod 2026-12-19 to 26: one free model, 307 hung attempts, 861 minutes, while the
 * same key served the rest). Beside `refusedModels` and not in it, because the same host answers `429`
 * between two hangs, and that hold would write over this one.
 */
export interface HungModel {
  /** Attempts in a row that ended with no response byte. Only an answer clears them. */
  readonly strikes: number
  /** The last hold, kept after an answer too. Past `until`, one request may probe. */
  readonly hold?: { readonly from: Date; readonly until: Date }
  /** The one request testing the pair after a hold, and when its claim lapses if it never reports. */
  readonly probe?: { readonly token: number; readonly until: Date }
}

/**
 * How an attempt that brought no response byte ended: at the router's own deadline, or after this long
 * by somebody else's hand (the client left, a gateway gave up).
 */
export type UnansweredAttempt = "deadline" | { readonly waitedMs: number }

export interface HungModelOptions {
  /** `ROUTING_HUNG_MODEL_AFTER_MS`: a shorter wait that somebody else ended says nothing. */
  readonly afterMs: number
  /** `ROUTING_FAILURE_THRESHOLD`: hung attempts in a row before the pair is held. */
  readonly threshold: number
  /** `ROUTING_HUNG_MODEL_HOLD_MS`: the first hold, doubling per hung probe. */
  readonly holdMs: number
  /** `ROUTING_HUNG_MODEL_MAX_HOLD_MS`: the ceiling on that doubling. */
  readonly maxHoldMs: number
}

/**
 * 60 s: under every client timeout seen in prod (70, 120, 180, 300 s). It judges no slow answer (one
 * in three of Gemini's free ones took longer): only attempts that never answered, and one answer
 * clears them.
 */
export const DEFAULT_HUNG_MODEL_AFTER_MS = 60_000
export const DEFAULT_HUNG_MODEL_HOLD_MS = 120_000
export const DEFAULT_HUNG_MODEL_MAX_HOLD_MS = 900_000

export function isHung(ending: UnansweredAttempt, options: HungModelOptions): boolean {
  return ending === "deadline" || ending.waitedMs >= options.afterMs
}

/**
 * One more hung attempt. One sent before the last hold formed is part of the incident that formed it,
 * whenever it ends: it steps nothing, and leaves a probe that is out meanwhile its turn.
 */
export function strikeHung(
  prior: HungModel | undefined,
  attempt: { readonly startedAt: Date; readonly endedAt: Date },
  options: HungModelOptions,
): HungModel {
  if (prior?.hold !== undefined && attempt.startedAt <= prior.hold.from) return prior
  const strikes = (prior?.strikes ?? 0) + 1
  const holds = strikes - options.threshold + 1
  if (holds < 1) return prior?.hold === undefined ? { strikes } : { strikes, hold: prior.hold }
  const from = attempt.endedAt
  const holdMs = backoffMs(holds, {
    baseBackoffMs: options.holdMs,
    maxBackoffMs: options.maxHoldMs,
  })
  return { strikes, hold: { from, until: new Date(from.getTime() + holdMs) } }
}

/** After an answer. A hold is over, and what was sent before it formed still counts for nothing. */
export function forgiveHung({ hold }: HungModel): HungModel | null {
  return hold === undefined ? null : { strikes: 0, hold: { from: hold.from, until: hold.from } }
}

/**
 * Why the pair takes no request at `now`, or `null` when it may. No `resetsAt` while a probe is out:
 * it ends when the model answers or its waiter gives up, and nobody knows which or when.
 */
export function hungHold(
  hung: HungModel | undefined,
  now: Date,
): { readonly resetsAt?: Date } | null {
  if (hung?.probe !== undefined && hung.probe.until > now) return {}
  return hung?.hold !== undefined && hung.hold.until > now ? { resetsAt: hung.hold.until } : null
}
