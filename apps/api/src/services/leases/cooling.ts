import type { AccountRow } from "@multi-ai-router/db"

/**
 * Vend accounts' rate-limit cooldowns, in process. An app's `rate_limited` report is
 * clock-recoverable, so it is never persisted as a durable block: prod runs one replica by design
 * (plan 101), and a restart that forgets a sixty-second cooldown only re-offers a key early — the
 * next app to hit the limit reports it again.
 *
 * **Every gate needs an exit, and this one's is its timer**: when a cooldown ends, `onExpired`
 * fires so the apps waiting on the pool hear `account.ready` instead of polling for it. The entry
 * stays until `clear` takes it, so of the timer and an operator only one announces the end.
 */

/** An account and the sealed key it holds: a cooldown is that key's, not the account's. */
export type VendKey = Pick<AccountRow, "id" | "authMaterial">

export interface VendCooling {
  /** Cools the account's key until `until`, replacing any cooldown the account had. */
  set(key: VendKey, until: Date): void
  /** When this key's cooldown ends, while that is still ahead of `now`. */
  until(key: VendKey, now: Date): Date | undefined
  /** Drops the account's cooldown and its timer. Whether it had one, running or just run out. */
  clear(accountId: string): boolean
  /** Cancels every timer. */
  stop(): void
}

export interface VendCoolingDeps {
  readonly now: () => Date
  /** Must not throw. The cooldown ran out; whoever `clear`s it announces that. */
  readonly onExpired: (accountId: string) => void
}

interface Cooldown {
  readonly authMaterial: string | null
  readonly until: Date
  readonly timer: ReturnType<typeof setTimeout>
}

/** `setTimeout` overflows to an immediate callback past this; a longer cooldown re-arms. */
const MAX_TIMER_MS = 2_147_483_647

export function createVendCooling(deps: VendCoolingDeps): VendCooling {
  const cooldowns = new Map<string, Cooldown>()

  const set = (key: VendKey, until: Date): void => {
    clearTimeout(cooldowns.get(key.id)?.timer)
    const wait = Math.min(Math.max(until.getTime() - deps.now().getTime(), 0), MAX_TIMER_MS)
    const timer = setTimeout(() => {
      if (until.getTime() > deps.now().getTime()) set(key, until)
      else deps.onExpired(key.id)
    }, wait)
    // A cooldown must never hold the process open at shutdown.
    timer.unref?.()
    cooldowns.set(key.id, { authMaterial: key.authMaterial, until, timer })
  }

  return {
    set,
    until: (key, now) => {
      const cooldown = cooldowns.get(key.id)
      return cooldown?.authMaterial === key.authMaterial && cooldown.until > now
        ? cooldown.until
        : undefined
    },
    clear: (accountId) => {
      clearTimeout(cooldowns.get(accountId)?.timer)
      return cooldowns.delete(accountId)
    },
    stop: () => {
      for (const { timer } of cooldowns.values()) clearTimeout(timer)
      cooldowns.clear()
    },
  }
}
