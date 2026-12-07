import type { VendAccountState } from "@multi-ai-router/core"

/**
 * Which vend account a new lease gets — pure, over a snapshot the service builds.
 *
 * Leases are **shared, not exclusive** (3 keys, 10 apps): every `ready` account is eligible, the
 * one holding the fewest active leases wins, and a tie is broken by the pool's round-robin counter
 * so equal accounts take turns rather than the first one taking every lease.
 *
 * Nothing ready is a specific answer, never a widening: cooling → wait until the earliest reset,
 * all exhausted → a human, nothing vendable at all → out of scope.
 */

export interface LeaseCandidate {
  readonly id: string
  readonly state: VendAccountState
  /** The cooldown's end, for a `cooling_down` candidate. */
  readonly resetAt?: Date
  readonly activeLeases: number
}

export type LeaseSelection =
  | { readonly kind: "selected"; readonly accountId: string }
  /** None ready, some cooling: retry at the earliest reset. */
  | { readonly kind: "cooling"; readonly retryAt: Date }
  /** None ready or cooling, some exhausted: only a top-up (or the refill probe) helps. */
  | { readonly kind: "exhausted" }
  /** Every vend account is `needs_reauth` or `disabled`: an operator must act. */
  | { readonly kind: "unavailable" }
  /** The pool holds no vend account at all. */
  | { readonly kind: "empty" }

/** `candidates` in the pool's declared order: the round-robin rotates over that order. */
export function selectLeaseAccount(
  candidates: readonly LeaseCandidate[],
  rotation: number,
): LeaseSelection {
  if (candidates.length === 0) return { kind: "empty" }

  const ready = candidates.filter((candidate) => candidate.state === "ready")
  if (ready.length > 0) {
    const fewest = Math.min(...ready.map((candidate) => candidate.activeLeases))
    const tied = ready.filter((candidate) => candidate.activeLeases === fewest)
    const pick = tied[Math.abs(rotation) % tied.length]
    if (pick !== undefined) return { kind: "selected", accountId: pick.id }
  }

  const resets = candidates.flatMap((candidate) =>
    candidate.state === "cooling_down" && candidate.resetAt !== undefined
      ? [candidate.resetAt.getTime()]
      : [],
  )
  if (resets.length > 0) return { kind: "cooling", retryAt: new Date(Math.min(...resets)) }
  if (candidates.some((candidate) => candidate.state === "exhausted")) return { kind: "exhausted" }
  return { kind: "unavailable" }
}
