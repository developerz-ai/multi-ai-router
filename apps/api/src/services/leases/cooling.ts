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
 * A cooldown belongs to the key that hit the limit, not to the account. The newest key each account is
 * known to hold is kept here too, so a verdict on a replaced one is refused in the same instant it
 * would take effect. The one replica that vends is the only writer.
 */

/** An account and which of its keys it holds: each new key adds one to `authRecoveryVersion`. */
export type VendKey = Pick<AccountRow, "id" | "authRecoveryVersion">

export interface VendCooling {
  /**
   * Learns that the account holds this key; an older key's cooldown is dropped with its timer.
   * `false`: it is known to hold a newer one, so whatever was read with this key is out of date.
   */
  holds(key: VendKey): boolean
  /**
   * Cools the key until `until`, replacing any shorter or longer cooldown it had. `false`, and
   * nothing cools, when the key was replaced ({@link holds}).
   */
  set(key: VendKey, until: Date): boolean
  /** The cooldown's end, while it is still ahead of `now`. */
  until(key: VendKey, now: Date): Date | undefined
  /** Drops the key's cooldown without announcing it (a durable state now speaks for the account). */
  clear(key: VendKey): void
  /** Cancels every timer. */
  stop(): void
}

export interface VendCoolingDeps {
  readonly now: () => Date
  /** Must not throw. Called once per cooldown that ran out on its own. */
  readonly onExpired: (key: VendKey) => void
}

/** The newest key an account is known to hold, and its cooldown while it has one. */
interface HeldKey {
  readonly version: number
  readonly cooldown?: { readonly until: Date; readonly timer: ReturnType<typeof setTimeout> }
}

/** `setTimeout` overflows to an immediate callback past this; a longer cooldown re-arms. */
const MAX_TIMER_MS = 2_147_483_647

export function createVendCooling(deps: VendCoolingDeps): VendCooling {
  const accounts = new Map<string, HeldKey>()

  /** Every write goes through here, so a cooldown never leaves its timer behind. */
  const put = (id: string, next: HeldKey): void => {
    clearTimeout(accounts.get(id)?.cooldown?.timer)
    accounts.set(id, next)
  }

  const cool = (id: string, version: number, until: Date): void => {
    const wait = Math.min(Math.max(until.getTime() - deps.now().getTime(), 0), MAX_TIMER_MS)
    const timer = setTimeout(() => {
      if (until.getTime() > deps.now().getTime()) return cool(id, version, until)
      put(id, { version })
      deps.onExpired({ id, authRecoveryVersion: version })
    }, wait)
    // A cooldown must never hold the process open at shutdown.
    timer.unref?.()
    put(id, { version, cooldown: { until, timer } })
  }

  const holds = ({ id, authRecoveryVersion: version }: VendKey): boolean => {
    const known = accounts.get(id)?.version ?? -1
    if (known < version) put(id, { version })
    return known <= version
  }

  return {
    holds,
    set: (key, until) => {
      if (!holds(key)) return false
      cool(key.id, key.authRecoveryVersion, until)
      return true
    },
    until: (key, now) => {
      const held = accounts.get(key.id)
      if (held?.version !== key.authRecoveryVersion) return undefined
      const until = held.cooldown?.until
      return until !== undefined && until.getTime() > now.getTime() ? until : undefined
    },
    clear: ({ id, authRecoveryVersion: version }) => {
      if (accounts.get(id)?.version === version) put(id, { version })
    },
    stop: () => {
      for (const { cooldown } of accounts.values()) clearTimeout(cooldown?.timer)
      accounts.clear()
    },
  }
}
