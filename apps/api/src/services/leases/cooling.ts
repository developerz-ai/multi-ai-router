/**
 * Vend accounts' rate-limit cooldowns, in process. An app's `rate_limited` report is
 * clock-recoverable, so it is never persisted as a durable block: prod runs one replica by design
 * (plan 101), and a restart that forgets a sixty-second cooldown only re-offers a key early — the
 * next app to hit the limit reports it again.
 *
 * **Every gate needs an exit, and this one's is its timer**: when a cooldown ends, `onExpired`
 * fires so the apps waiting on the pool hear `account.ready` instead of polling for it.
 */

export interface VendCooling {
  /** Cools `accountId` until `until`, replacing any shorter or longer cooldown it had. */
  set(accountId: string, until: Date): void
  /** The cooldown's end, while it is still ahead of `now`. */
  until(accountId: string, now: Date): Date | undefined
  /** Drops a cooldown without announcing it (a durable state now speaks for the account). */
  clear(accountId: string): void
  /** Cancels every timer. */
  stop(): void
}

export interface VendCoolingDeps {
  readonly now: () => Date
  /** Must not throw. Called once per cooldown that ran out on its own. */
  readonly onExpired: (accountId: string) => void
}

/** `setTimeout` overflows to an immediate callback past this; a longer cooldown re-arms. */
const MAX_TIMER_MS = 2_147_483_647

export function createVendCooling(deps: VendCoolingDeps): VendCooling {
  const entries = new Map<string, { until: Date; timer: ReturnType<typeof setTimeout> }>()

  const drop = (accountId: string): void => {
    const entry = entries.get(accountId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    entries.delete(accountId)
  }

  const arm = (accountId: string, until: Date): ReturnType<typeof setTimeout> => {
    const wait = Math.min(Math.max(until.getTime() - deps.now().getTime(), 0), MAX_TIMER_MS)
    const timer = setTimeout(() => {
      const entry = entries.get(accountId)
      if (entry === undefined || entry.until !== until) return
      if (until.getTime() > deps.now().getTime()) {
        entries.set(accountId, { until, timer: arm(accountId, until) })
        return
      }
      entries.delete(accountId)
      deps.onExpired(accountId)
    }, wait)
    // A cooldown must never hold the process open at shutdown.
    timer.unref?.()
    return timer
  }

  return {
    set: (accountId, until) => {
      drop(accountId)
      entries.set(accountId, { until, timer: arm(accountId, until) })
    },
    until: (accountId, now) => {
      const entry = entries.get(accountId)
      return entry !== undefined && entry.until.getTime() > now.getTime() ? entry.until : undefined
    },
    clear: drop,
    stop: () => {
      for (const accountId of [...entries.keys()]) drop(accountId)
    },
  }
}
