import type { AccountStatus } from "@multi-ai-router/core"
import type { AccountBreakerRow } from "@multi-ai-router/db"

/** Durable facts from the unmodified catalog row; never a health overlay. */
export interface HealthAccountFacts {
  readonly lifecycleVersion: number
  readonly healthRecoveryVersion: number
  readonly authRecoveryVersion: number
  readonly authMaterial: string | null
  readonly status: AccountStatus
  readonly recoveryGeneration?: string | null
  readonly breaker?: AccountBreakerRow
}

/** Project only durable facts; do not retain driver, quota, or routing snapshots in observations. */
export function accountHealthFacts(
  account: Omit<HealthAccountFacts, "status"> & {
    readonly snapshot: {
      readonly status: AccountStatus
      readonly recovery?: { readonly generation: string }
    }
  },
): HealthAccountFacts {
  return {
    lifecycleVersion: account.lifecycleVersion,
    healthRecoveryVersion: account.healthRecoveryVersion,
    authRecoveryVersion: account.authRecoveryVersion,
    authMaterial: account.authMaterial,
    status: account.snapshot.status,
    recoveryGeneration: account.snapshot.recovery?.generation ?? null,
    ...(account.breaker === undefined ? {} : { breaker: account.breaker }),
  }
}

export interface HealthObservation extends HealthAccountFacts {
  readonly observationGeneration: number
  readonly verdictVersion: number
}

/** The same account state, whatever has been written to its breaker row. */
function sameAccount(left: HealthAccountFacts, right: HealthAccountFacts): boolean {
  return (
    left.lifecycleVersion === right.lifecycleVersion &&
    left.healthRecoveryVersion === right.healthRecoveryVersion &&
    left.authRecoveryVersion === right.authRecoveryVersion &&
    left.authMaterial === right.authMaterial &&
    left.status === right.status &&
    (left.recoveryGeneration ?? null) === (right.recoveryGeneration ?? null)
  )
}

const breakerRevision = (facts: HealthAccountFacts): number => facts.breaker?.revision ?? 0

export function sameAccountFacts(left: HealthAccountFacts, right: HealthAccountFacts): boolean {
  return sameAccount(left, right) && breakerRevision(left) === breakerRevision(right)
}

/** Independent epochs survive replicas missing intermediate commits. */
export function recoveryKind(
  before: HealthAccountFacts | undefined,
  after: HealthAccountFacts,
): "full" | "authentication" | null {
  if (before === undefined) return null
  if (after.healthRecoveryVersion > before.healthRecoveryVersion) return "full"
  if (
    after.status === "disabled" ||
    after.status === "exhausted" ||
    after.status === "needs_reauth"
  )
    return null
  if (
    after.authRecoveryVersion > before.authRecoveryVersion ||
    (after.status === "active" && after.authMaterial !== before.authMaterial)
  ) {
    return "authentication"
  }
  return null
}

/** The freshest captured observation wins, irrespective of callback arrival order. */
export function newerObservation(left: HealthObservation, right: HealthObservation): boolean {
  return (
    left.observationGeneration > right.observationGeneration ||
    (left.observationGeneration === right.observationGeneration &&
      left.lifecycleVersion > right.lifecycleVersion)
  )
}

interface HeldObservation {
  readonly facts: HealthAccountFacts
  readonly generation: number
  verdictVersion: number
}

/** Local ordering over durable facts. Catalog installation is the only reconciliation authority. */
export function createHealthObservations() {
  const held = new Map<string, HeldObservation>()
  let generation = 0
  const reconcile = (
    accountId: string,
    facts: HealthAccountFacts,
  ): "full" | "authentication" | "none" | null => {
    const previous = held.get(accountId)
    if (previous !== undefined && sameAccountFacts(previous.facts, facts)) return null
    // A preselected request must never move health backwards across an operator mutation.
    if (previous !== undefined && facts.lifecycleVersion < previous.facts.lifecycleVersion)
      return null
    if (
      previous !== undefined &&
      facts.lifecycleVersion === previous.facts.lifecycleVersion &&
      (facts.healthRecoveryVersion < previous.facts.healthRecoveryVersion ||
        facts.authRecoveryVersion < previous.facts.authRecoveryVersion ||
        (facts.healthRecoveryVersion === previous.facts.healthRecoveryVersion &&
          facts.authRecoveryVersion === previous.facts.authRecoveryVersion &&
          facts.authMaterial === previous.facts.authMaterial &&
          breakerRevision(facts) < breakerRevision(previous.facts)))
    ) {
      return null
    }
    const kind = recoveryKind(previous?.facts, facts)
    held.set(accountId, {
      facts,
      generation: ++generation,
      verdictVersion: previous?.verdictVersion ?? 0,
    })
    return kind ?? "none"
  }
  const accepts = (accountId: string, observation?: HealthObservation): boolean => {
    if (observation === undefined) return true
    const current = held.get(accountId)
    return (
      current !== undefined &&
      current.generation === observation.observationGeneration &&
      sameAccountFacts(current.facts, observation)
    )
  }
  return {
    reconcile,
    capture(accountId: string, facts: HealthAccountFacts): HealthObservation {
      // Existing facts may be newer than this plan, especially after a same-L token rotation.
      if (!held.has(accountId)) reconcile(accountId, facts)
      const current = held.get(accountId)
      // An acknowledged flush of our own is ahead of the catalog until its next refresh. Captured at
      // the catalog's revision, every verdict in between would be fenced off as stale.
      const { breaker } =
        current !== undefined &&
        sameAccount(current.facts, facts) &&
        breakerRevision(current.facts) > breakerRevision(facts)
          ? current.facts
          : facts
      return {
        lifecycleVersion: facts.lifecycleVersion,
        healthRecoveryVersion: facts.healthRecoveryVersion,
        authRecoveryVersion: facts.authRecoveryVersion,
        authMaterial: facts.authMaterial,
        status: facts.status,
        recoveryGeneration: facts.recoveryGeneration ?? null,
        ...(breaker === undefined ? {} : { breaker }),
        observationGeneration: current?.generation ?? 0,
        verdictVersion: current?.verdictVersion ?? 0,
      }
    },
    accepts,
    acceptsSuccess(accountId: string, observation?: HealthObservation): boolean {
      return (
        accepts(accountId, observation) &&
        (observation === undefined ||
          held.get(accountId)?.verdictVersion === observation.verdictVersion)
      )
    },
    /**
     * The same attempt's observation, moved over verdict changes it lived through itself: a probe
     * settled at its first model output keeps the right to report how its stream ended. Anything that
     * changed the account or its credential leaves the observation stale, as captured.
     */
    follow(accountId: string, observation: HealthObservation): HealthObservation {
      const current = held.get(accountId)
      if (
        current === undefined ||
        current.facts.lifecycleVersion !== observation.lifecycleVersion ||
        current.facts.healthRecoveryVersion !== observation.healthRecoveryVersion ||
        current.facts.authRecoveryVersion !== observation.authRecoveryVersion ||
        current.facts.authMaterial !== observation.authMaterial ||
        current.facts.status !== observation.status
      )
        return observation
      return {
        ...current.facts,
        observationGeneration: current.generation,
        verdictVersion: current.verdictVersion,
      }
    },
    advanceVerdict(accountId: string): void {
      const current = held.get(accountId)
      if (current !== undefined) current.verdictVersion += 1
    },
    forget(accountId: string): void {
      held.delete(accountId)
    },
  }
}
