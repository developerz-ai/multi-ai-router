import { backoffMs } from "../routing/backoff"
import type { RecoveryCoordinatorConfig, RecoveryOutcome } from "./types"

/** `nextAllowedAt` is a duration from the database's own clock, and a duration is never zero. */
const AT_ONCE_MS = 1

/** What the recovery row says: only the coordinator tells the two early exits from `uncertain`. */
export function storedState(state: RecoveryOutcome["state"]): "succeeded" | "failed" | "uncertain" {
  return state === "abandoned" || state === "yielded" ? "uncertain" : state
}

interface Run {
  readonly count: number
  /** When the last one's successor could start. */
  readonly nextAt: number
}

/**
 * How long an account waits for its next recovery probe after an outcome.
 *
 * A probe whose client left proved nothing, so the first one costs the account nothing: the next
 * request may start at once. Clients that keep leaving with no verdict in between are what an account
 * that never answers looks like, so each further one doubles from the coordinator's own interval up to
 * the recovery cooldown. A run ends at a verdict, or once a whole cooldown passes with no new one.
 *
 * In memory, on the replica that held the permits. The wait itself is written to the shared recovery
 * row, so every replica honours it; a restart or another replica only starts its own short run.
 */
export function createAbandonedRuns(
  config: Pick<RecoveryCoordinatorConfig, "intervalMs" | "cooldownMs">,
  now: () => Date,
) {
  const runs = new Map<string, Run>()
  const countOf = (accountId: string): number => {
    const run = runs.get(accountId)
    return run === undefined || now().getTime() - run.nextAt > config.cooldownMs ? 0 : run.count
  }
  const cooldownMs = ({ accountId, state }: RecoveryOutcome): number => {
    // Never a run of its own: each one is bounded by the client waiting for it or the models left.
    if (state === "yielded") return AT_ONCE_MS
    if (state !== "abandoned") return config.cooldownMs
    const earlier = countOf(accountId)
    return earlier === 0
      ? AT_ONCE_MS
      : backoffMs(earlier, { baseBackoffMs: config.intervalMs, maxBackoffMs: config.cooldownMs })
  }
  return {
    cooldownMs,
    /** Once per outcome the database took, so a retried write is not a second client. */
    settled(outcome: RecoveryOutcome): void {
      if (outcome.state === "succeeded" || outcome.state === "failed")
        runs.delete(outcome.accountId)
      else if (outcome.state === "abandoned")
        runs.set(outcome.accountId, {
          nextAt: now().getTime() + cooldownMs(outcome),
          count: countOf(outcome.accountId) + 1,
        })
    },
    forget: (accountId: string): void => void runs.delete(accountId),
  }
}
