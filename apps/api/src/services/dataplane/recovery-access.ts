import type { AccountObservation } from "@multi-ai-router/db"
import {
  UpstreamAdmissionRefused,
  type UpstreamStartGuard,
} from "../../providers/upstream-admission"
import type { AutomaticRecoveryRequest, RecoveryCoordinator, RecoveryOutcome } from "../recovery"
import {
  type AccountSnapshot,
  type Candidate,
  DEFAULT_QUOTA_SPENT_THRESHOLD,
  findSpentWindow,
} from "../routing"
import { recoveryAllowsQuota, recoveryIsGated } from "../routing/recovery-filter"
import type { HealthStore } from "./health"
import type { createRecoveryCapabilities, RecoveryCapability } from "./recovery-capability"
import { overlayHealth } from "./snapshot"
import type { RoutableAccount, RoutingCatalog } from "./types"

export interface RecoveryAttempt {
  readonly designated: boolean
  /**
   * A designated attempt with no permit here: its start guard would refuse it. Asked before the body
   * is built, so a request polling for a permit does not prepare a whole upstream turn per poll.
   */
  awaitsPermit?(): boolean
  started(): boolean
  readonly beforeUpstreamStart?: UpstreamStartGuard
  finish(state: RecoveryOutcome["state"]): void
}
export interface RecoveryAccess {
  readonly quotaStaleAfterMs: number
  readonly catalog: RoutingCatalog
  currentSnapshot(accountId: string): AccountSnapshot | undefined
  /**
   * A permit for this account was issued and is no longer available here: a request holds it, so
   * its probe is on the wire and settles the account one way or the other.
   */
  probing?(accountId: string): boolean
  /**
   * A request is waiting for this account: the router's own probe of it, if one is on the wire, gives
   * its permit back (`recovery-probe.ts`). False when there is none; a client's probe is never cut.
   */
  readonly yieldProbe?: (accountId: string) => boolean
  hint(accountId: string, reason: AutomaticRecoveryRequest["reason"]): void
  prepare(
    account: RoutableAccount,
    candidate: Candidate,
    quotaSpentThreshold?: number,
  ): RecoveryAttempt
  forget(accountId: string): void
}
export function createRecoveryAccess(deps: {
  catalog: RoutingCatalog
  readAccount: (id: string) => RoutableAccount | undefined
  coordinator: RecoveryCoordinator
  health: Pick<HealthStore, "stateOf">
  capabilities: ReturnType<typeof createRecoveryCapabilities>
  now: () => Date
  retryAfterMs: number
  quotaStaleAfterMs: number
  quotaSpentThreshold?: number
}): RecoveryAccess {
  const current = deps.readAccount
  const observation = (account: RoutableAccount): AccountObservation => ({
    lifecycleVersion: account.lifecycleVersion,
    authMaterial: account.authMaterial,
    status: account.snapshot.status,
  })
  const hint: RecoveryAccess["hint"] = (accountId, reason) => {
    const account = current(accountId)
    if (account === undefined) return
    deps.coordinator.demand(accountId)
    deps.coordinator.requestAutomatic({
      accountId,
      expected: observation(account),
      expectedRecoveryRevision: account.recovery?.revision ?? null,
      reason,
    })
  }
  return {
    quotaStaleAfterMs: deps.quotaStaleAfterMs,
    catalog: {
      pools: () => deps.catalog.pools(),
      accounts: () =>
        deps.catalog.accounts().map((account) => {
          const recovery = account.snapshot.recovery
          // Only a gating generation reads the two members below; a settled one keeps the row's
          // identity, which is what `overlayMemo` (snapshot.ts) is keyed on.
          if (recovery === undefined || !recoveryIsGated(account.snapshot)) return account
          const available = deps.capabilities.available(account.id)
          const deadline = Math.max(
            deps.now().getTime() + deps.retryAfterMs,
            recovery.state === "failed" || recovery.state === "uncertain"
              ? recovery.nextAllowedAt.getTime()
              : 0,
          )
          return {
            ...account,
            snapshot: {
              ...account.snapshot,
              recovery: {
                ...recovery,
                localAvailable: available !== undefined,
                retryAt: new Date(deadline),
              },
            },
          }
        }),
    },
    currentSnapshot(id) {
      const account = current(id)
      return account === undefined
        ? undefined
        : overlayHealth(account.snapshot, deps.health.stateOf(id))
    },
    probing(id) {
      return (
        current(id)?.snapshot.recovery?.state === "issued" &&
        deps.capabilities.available(id) === undefined
      )
    },
    hint,
    prepare(
      account,
      candidate,
      quotaSpentThreshold = deps.quotaSpentThreshold ?? DEFAULT_QUOTA_SPENT_THRESHOLD,
    ) {
      const recovery = candidate.account.recovery
      const gated =
        recovery !== undefined && recovery.state !== "succeeded" && recovery.state !== "cancelled"
      let started = false
      if (!candidate.halfOpen && !gated)
        return {
          started: () => started,
          designated: false,
          beforeUpstreamStart: () => {
            const latest = current(account.id)
            if (
              latest === undefined ||
              latest.lifecycleVersion !== account.lifecycleVersion ||
              latest.authMaterial !== account.authMaterial
            )
              throw new UpstreamAdmissionRefused()
            const live = overlayHealth(latest.snapshot, deps.health.stateOf(account.id))
            if (
              live.status !== "active" ||
              recoveryIsGated(live) ||
              findSpentWindow(live, deps.now(), quotaSpentThreshold, candidate.upstreamModel) !==
                null
            )
              throw new UpstreamAdmissionRefused()
            started = true
          },
          finish: () => {},
        }
      if (deps.capabilities.available(account.id) === undefined)
        hint(account.id, "cooldown-expired")
      let consumed: RecoveryCapability | undefined
      return {
        designated: true,
        awaitsPermit: () =>
          recovery === undefined ||
          deps.capabilities.available(account.id)?.generation !== recovery.generation,
        started: () => consumed !== undefined,
        beforeUpstreamStart: Object.assign(
          () => {
            const latest = current(account.id)
            if (latest === undefined) throw new UpstreamAdmissionRefused()
            const live = overlayHealth(latest.snapshot, deps.health.stateOf(account.id))
            const now = deps.now()
            if (
              live.status === "disabled" ||
              live.status === "exhausted" ||
              live.status === "needs_reauth" ||
              (live.health.cooldownUntil !== undefined && live.health.cooldownUntil > now) ||
              !recoveryAllowsQuota(
                {
                  ...live,
                  recovery:
                    live.recovery === undefined
                      ? undefined
                      : {
                          ...live.recovery,
                          localAvailable: deps.capabilities.available(account.id) !== undefined,
                        },
                },
                now,
                quotaSpentThreshold,
                candidate.upstreamModel,
              )
            )
              throw new UpstreamAdmissionRefused()
            const generation = recovery?.generation
            consumed =
              generation === undefined
                ? undefined
                : deps.capabilities.consume(account.id, generation)
            if (consumed === undefined) {
              hint(account.id, "cooldown-expired")
              throw new UpstreamAdmissionRefused()
            }
          },
          { singleStart: true },
        ),
        finish: (state) => {
          if (consumed === undefined) return
          deps.coordinator.recordOutcome({
            accountId: consumed.accountId,
            generation: consumed.generation,
            permitId: consumed.permitId,
            ownershipEpoch: consumed.ownershipEpoch,
            expected: consumed.expected,
            state,
          })
          deps.capabilities.completed(consumed.accountId, consumed.generation, consumed.permitId)
        },
      }
    },
    forget(accountId) {
      deps.capabilities.forget(accountId)
      deps.coordinator.forget(accountId)
    },
  }
}
