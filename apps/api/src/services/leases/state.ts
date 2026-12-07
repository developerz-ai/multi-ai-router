import type { AccountStatus, LeaseReportState, VendAccountState } from "@multi-ai-router/core"

/**
 * Key vending's pure state rules (docs/plans/2026/12/06/101-key-vending/overview.md): how a vend
 * account's durable status and its in-process cooldown read to an app, what an app's report does
 * to it, and how long a lease lives. No clock, no store — every instant is handed in.
 */

export interface VendStateInput {
  readonly status: AccountStatus
  /** Holds no key at all: nothing to lease, so it reads like a key the platform refused. */
  readonly hasCredential: boolean
  /** The in-process rate-limit cooldown, when one is set. */
  readonly coolingUntil?: Date
}

export function vendStateOf(input: VendStateInput, now: Date): VendAccountState {
  if (input.status === "disabled") return "disabled"
  if (input.status === "needs_reauth" || !input.hasCredential) return "needs_reauth"
  if (input.status === "exhausted") return "exhausted"
  if (input.coolingUntil !== undefined && input.coolingUntil.getTime() > now.getTime())
    return "cooling_down"
  // A stored `cooling_down` has no clock of its own here (vend cooldowns live in memory): ready.
  return "ready"
}

/** What an app's report does to the account behind the lease. */
export type ReportVerdict =
  | { readonly kind: "exhausted" }
  | { readonly kind: "needs_reauth" }
  | { readonly kind: "cooling_down"; readonly until: Date }

export function reportVerdict(
  state: LeaseReportState,
  retryAfterSeconds: number | undefined,
  defaultCooldownSeconds: number,
  now: Date,
): ReportVerdict {
  if (state === "exhausted") return { kind: "exhausted" }
  if (state === "invalid") return { kind: "needs_reauth" }
  const seconds = retryAfterSeconds ?? defaultCooldownSeconds
  return { kind: "cooling_down", until: new Date(now.getTime() + seconds * 1_000) }
}

export interface LeaseTtlConfig {
  readonly leaseDefaultTtlSeconds: number
  readonly leaseMaxTtlSeconds: number
}

/** A lease's expiry: the asked TTL, else the default, never past the ceiling. */
export function leaseExpiry(
  now: Date,
  ttlSeconds: number | undefined,
  config: LeaseTtlConfig,
): Date {
  const seconds = Math.min(ttlSeconds ?? config.leaseDefaultTtlSeconds, config.leaseMaxTtlSeconds)
  return new Date(now.getTime() + seconds * 1_000)
}

/** Whole seconds until `at`, at least one: a `Retry-After: 0` invites a retry storm. */
export function secondsUntil(at: Date, now: Date): number {
  return Math.max(1, Math.ceil((at.getTime() - now.getTime()) / 1_000))
}
