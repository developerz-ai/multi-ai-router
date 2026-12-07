import { atLeastOne, wholeNumber } from "./fields"

/**
 * Key vending (docs/plans/2026/12/06/101-key-vending/overview.md): lease TTLs, the rate-limited
 * cooldown, the refill probe's cadence and threshold, lease retention and the SSE keepalive. Every
 * one is config (non-negotiable 11).
 */
export const VEND_ENV_FIELDS = {
  VEND_LEASE_DEFAULT_TTL_SECONDS: atLeastOne.optional(),
  VEND_LEASE_MAX_TTL_SECONDS: atLeastOne.optional(),
  VEND_RATE_LIMIT_COOLDOWN_SECONDS: atLeastOne.optional(),
  VEND_REFILL_INTERVAL_MINUTES: atLeastOne.optional(),
  VEND_REFILL_BATCH_SIZE: atLeastOne.optional(),
  // Zero is a setting: ready again as soon as the balance is above zero.
  VEND_REFILL_MIN_BALANCE: wholeNumber.optional(),
  VEND_LEASE_RETENTION_DAYS: atLeastOne.optional(),
  VEND_EVENTS_KEEPALIVE_SECONDS: atLeastOne.optional(),
  LEASE_SWEEP_INTERVAL_MINUTES: atLeastOne.optional(),
}

type VendEnv = { readonly [K in keyof typeof VEND_ENV_FIELDS]?: number }

export function readVendEnv(raw: VendEnv) {
  const leaseMaxTtlSeconds = raw.VEND_LEASE_MAX_TTL_SECONDS ?? 86_400
  return {
    vend: {
      // Never longer than the ceiling: a default past it would be clamped on every lease anyway.
      leaseDefaultTtlSeconds: Math.min(
        raw.VEND_LEASE_DEFAULT_TTL_SECONDS ?? 900,
        leaseMaxTtlSeconds,
      ),
      leaseMaxTtlSeconds,
      rateLimitCooldownSeconds: raw.VEND_RATE_LIMIT_COOLDOWN_SECONDS ?? 60,
      refillIntervalMinutes: raw.VEND_REFILL_INTERVAL_MINUTES ?? 15,
      // Balance GETs per tick, longest-unprobed first — the same bound `balance_read` keeps.
      refillBatchSize: raw.VEND_REFILL_BATCH_SIZE ?? 25,
      refillMinBalance: raw.VEND_REFILL_MIN_BALANCE ?? 0,
      leaseRetentionDays: raw.VEND_LEASE_RETENTION_DAYS ?? 30,
      eventsKeepaliveSeconds: raw.VEND_EVENTS_KEEPALIVE_SECONDS ?? 20,
      leaseSweepIntervalMinutes: raw.LEASE_SWEEP_INTERVAL_MINUTES ?? 5,
    },
  }
}

export type VendConfig = ReturnType<typeof readVendEnv>["vend"]
