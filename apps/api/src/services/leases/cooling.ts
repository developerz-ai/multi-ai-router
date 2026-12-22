import type { AccountRow } from "@multi-ai-router/db"

/**
 * Vend accounts' rate-limit cooldowns, in process. An app's `rate_limited` report is
 * clock-recoverable, so it is never persisted as a durable block: prod runs one replica by design
 * (plan 101), and a restart that forgets a sixty-second cooldown only re-offers a key early — the
 * next app to hit the limit reports it again.
 *
 * **Every gate needs an exit, and this one's is its timer**: when a cooldown ends, `onExpired`
 * fires so the apps waiting on the pool hear `account.ready` instead of polling for it.
 *
 * A cooldown belongs to the key that hit the limit, not to the account: a replaced key's is never
 * read again, and a late report on it can neither set nor clear its successor's.
 */

/** An account and the key it holds, still sealed. Each sealing differs, so it names one key. */
export type VendKey = Pick<AccountRow, "id" | "authMaterial">

export interface VendCooling {
  /** Cools the key until `until`, replacing any shorter or longer cooldown it had. */
  set(key: VendKey, until: Date): void
  /** The cooldown's end, while it is still ahead of `now`. */
  until(key: VendKey, now: Date): Date | undefined
  /** Drops a cooldown without announcing it (a durable state now speaks for the account). */
  clear(key: VendKey): void
  /** Cancels every timer. */
  stop(): void
}

export interface VendCoolingDeps {
  readonly now: () => Date
  /** Must not throw. Called once per cooldown that ran out on its own. */
  readonly onExpired: (key: VendKey) => void
}

/** `setTimeout` overflows to an immediate callback past this; a longer cooldown re-arms. */
const MAX_TIMER_MS = 2_147_483_647

const entryId = (key: VendKey): string => `${key.id} ${key.authMaterial}`

export function createVendCooling(deps: VendCoolingDeps): VendCooling {
  const entries = new Map<string, { until: Date; timer: ReturnType<typeof setTimeout> }>()

  const drop = (id: string): void => {
    const entry = entries.get(id)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    entries.delete(id)
  }

  const arm = (key: VendKey, until: Date): ReturnType<typeof setTimeout> => {
    const id = entryId(key)
    const wait = Math.min(Math.max(until.getTime() - deps.now().getTime(), 0), MAX_TIMER_MS)
    const timer = setTimeout(() => {
      const entry = entries.get(id)
      if (entry === undefined || entry.until !== until) return
      if (until.getTime() > deps.now().getTime()) {
        entries.set(id, { until, timer: arm(key, until) })
        return
      }
      entries.delete(id)
      deps.onExpired(key)
    }, wait)
    // A cooldown must never hold the process open at shutdown.
    timer.unref?.()
    return timer
  }

  return {
    set: ({ id, authMaterial }, until) => {
      const key = { id, authMaterial }
      drop(entryId(key))
      entries.set(entryId(key), { until, timer: arm(key, until) })
    },
    until: (key, now) => {
      const entry = entries.get(entryId(key))
      return entry !== undefined && entry.until.getTime() > now.getTime() ? entry.until : undefined
    },
    clear: (key) => drop(entryId(key)),
    stop: () => {
      for (const id of [...entries.keys()]) drop(id)
    },
  }
}
