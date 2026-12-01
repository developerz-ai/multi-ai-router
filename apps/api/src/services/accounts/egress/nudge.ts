import { describeError } from "@multi-ai-router/core"
import type { Logger } from "../../../logging/logger"

/**
 * Brings `egress_proxy_check` forward for an account whose request got no answer through its proxy
 * (docs/idea/03-providers.md#egress-proxy). It changes only *when* that account is checked: the
 * sweep's own probe still decides, under the task's advisory lock, with the same repair rules.
 *
 * `nudge` is on the request path, so it is synchronous, in memory and O(1): no I/O, no await, no
 * throw. Many nudges within `delayMs` make one early run, and an account handed to a sweep is not
 * accepted again for `minGapMs`. Each replica nudges its own scheduler; the lock still makes one run.
 */

/** Timers plus a monotonic clock. Injected in tests; unref'd real timers otherwise. */
export interface NudgeClock {
  after(delayMs: number, fn: () => void): () => void
  now(): number
}

export const SYSTEM_NUDGE_CLOCK: NudgeClock = {
  after(delayMs, fn) {
    const handle = setTimeout(fn, delayMs)
    // A pending early check must never be the reason the process stays alive.
    handle.unref?.()
    return () => clearTimeout(handle)
  },
  now: () => performance.now(),
}

/**
 * Runs the check now. Resolves true when a sweep ran to the end, so nudges that arrived during it
 * may earn another run; false (another replica held the lock, shutdown) leaves them to the timer.
 */
export type EarlyCheck = () => Promise<boolean>

export interface EgressCheckNudge {
  /** A request through this account's proxy got no answer. Never throws. */
  nudge(accountId: string): void
  /** The accounts nudged since the last sweep, handed to this one and forgotten here. */
  take(): readonly string[]
  /** Wired once the scheduler exists; nudges before that wait for it. */
  attach(run: EarlyCheck): void
  /** Shutdown: no further early run is armed. */
  stop(): void
}

export function createEgressCheckNudge(input: {
  readonly delayMs: number
  readonly minGapMs: number
  readonly logger: Pick<Logger, "warn">
  readonly clock?: NudgeClock
}): EgressCheckNudge {
  const clock = input.clock ?? SYSTEM_NUDGE_CLOCK
  const pending = new Set<string>()
  /** When each account was last handed to a sweep. Pruned on `take`, so it stays fleet-sized. */
  const taken = new Map<string, number>()
  let run: EarlyCheck | undefined
  let cancel: (() => void) | undefined
  let running = false
  let stopped = false

  const arm = (): void => {
    if (stopped || running || cancel !== undefined || run === undefined || pending.size === 0)
      return
    cancel = clock.after(input.delayMs, fire)
  }

  const fire = (): void => {
    cancel = undefined
    if (run === undefined || stopped) return
    running = true
    run()
      .catch((error: unknown) => {
        input.logger.warn("early egress proxy check failed", {
          component: "egress-proxy",
          reason: describeError(error, 200),
        })
        return false
      })
      .then((ran) => {
        running = false
        if (ran) arm()
      })
  }

  return {
    nudge(accountId) {
      if (stopped || pending.has(accountId)) return
      const last = taken.get(accountId)
      if (last !== undefined && clock.now() - last < input.minGapMs) return
      pending.add(accountId)
      arm()
    },

    take() {
      const at = clock.now()
      for (const [id, when] of taken) if (at - when >= input.minGapMs) taken.delete(id)
      const ids = [...pending]
      pending.clear()
      for (const id of ids) taken.set(id, at)
      return ids
    },

    attach(next) {
      run = next
      arm()
    },

    stop() {
      stopped = true
      cancel?.()
      cancel = undefined
    },
  }
}
