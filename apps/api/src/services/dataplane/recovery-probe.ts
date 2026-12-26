import type { Logger } from "../../logging/logger"
import type { RateLimitSignal, UpstreamFailureKind } from "../../providers"
import type { BillingRule, Candidate } from "../routing"
import { recoveryAwaitsProbe } from "../routing/recovery-filter"
import type { HealthStore } from "./health"
import { accountHealthFacts } from "./health-observation"
import type { RecoveryAccess } from "./recovery-access"
import type { RecoveryCapability } from "./recovery-capability"
import { everyModelRefused, type ProbeModel, probeModel } from "./recovery-probe-model"
import { settleProbe } from "./recovery-probe-verdict"

export { type ProbeModel, probeModel }

import type { Reach } from "./recovery-reach"
import type { RoutableAccount } from "./types"

/**
 * The router's own recovery probe. A permit used to settle only when a client request spent it, so
 * an account with no traffic — or a client backing off past `RECOVERY_MAXIMUM_OUTCOME_MS` — saw every
 * re-check end `uncertain` and stayed out of rotation (prod, 2026-11-05: zai and MiniMax). Now a
 * permit nobody took within the request wait budget is spent by one minimal request the router sends
 * itself, and a failed or uncertain recovery past `nextAllowedAt` on a reachable account is reopened
 * without a client.
 *
 * Bounded by construction: one offer per installed permit (one permit per generation), consumed
 * through the same designated start guard a client request uses, so a client that takes the permit
 * first leaves the router nothing to send, and one that arrives later takes it back (`yieldTo`).
 * Nothing is offered or sent once issuance closes. A probe that failed on every model strikes the
 * breaker (`recovery-probe-verdict.ts`), whose running clock `recoveryAwaitsProbe` respects before any
 * reopen. Two cases stop further offers to an account until its lifecycle changes (a re-check, a
 * credential or status edit) or the process restarts: its transport refuses before admission, or the
 * upstream refuses the probe's own request (`client-error`, `model-unsupported`) on every model. The
 * second also ends once there is a model to ask that did not: one a client was served, or a new one
 * declared.
 */

/** What one router-sent probe came back with. */
export type RecoveryProbeResult =
  /** The provider answered (or the attempt failed on the wire). */
  | {
      readonly kind: "answered"
      readonly ok: boolean
      readonly failureKind?: UpstreamFailureKind
      readonly message: string
    }
  /** The permit's start guard refused: a client took the permit, or the account changed. */
  | { readonly kind: "declined" }
  /** The transport refused before admission: this account cannot be probed as configured. */
  | { readonly kind: "refused"; readonly reason: string }

export type RecoveryProbeSend = (input: {
  readonly accountId: string
  readonly model: string
  readonly startGuard: () => Promise<void>
  /** The probe's rate-limit reading, folded only after its verdict (`chain-recovery.ts` order). */
  readonly rateLimitSink: (signal: RateLimitSignal) => void
  /** Absent is the permit's own probe; the hourly recheck names itself on the audit row. */
  readonly trigger?: "cooldown_recheck"
  /** Aborts when a waiting client takes the permit back. */
  readonly signal?: AbortSignal
  /** How long the ping may take where nothing is queued or launched for it (`test-now.ts`). */
  readonly deadlineMs?: number
}) => Promise<RecoveryProbeResult>

export interface RecoveryProbeDeps {
  readonly access: RecoveryAccess
  readonly accounts: () => readonly RoutableAccount[]
  readonly readAccount: (id: string) => RoutableAccount | undefined
  readonly available: (id: string) => RecoveryCapability | undefined
  /** The coordinator still issues: false from the shutdown signal on. */
  readonly issuing: () => boolean
  /** What some usable router key can route to (`recovery-reach.ts`). */
  readonly reach: () => Promise<Reach>
  readonly health: Pick<
    HealthStore,
    | "captureAttempt"
    | "recordSuccess"
    | "recordFailure"
    | "applyRateLimit"
    | "probeHistory"
    | "completionAnswered"
    | "probeFailed"
  >
  /** Each provider's default probe model, used only when an account declares no models of its own. */
  readonly models: Readonly<Record<string, string>>
  readonly billingRule?: BillingRule | undefined
  /** `RECOVERY_REQUEST_WAIT_MS`: a client already waiting for the permit gets it first. */
  readonly graceMs: number
  /** The least a permit given back is held for the client that asked for it, whatever `graceMs` is. */
  readonly yieldGraceMs: number
  /**
   * The longest a client waits on a probe (`RECOVERY_PROBE_WAIT_MS`): a ping that outlasts it holds
   * the account's one permit from everyone. Absent when no client waits at all.
   */
  readonly deadlineMs?: number
  readonly quotaSpentThreshold: number
  readonly schedule: (work: () => void, delayMs: number) => () => void
  readonly now: () => Date
  readonly log: Pick<Logger, "info" | "warn">
}

export function createRecoveryProbe(deps: RecoveryProbeDeps) {
  let send: RecoveryProbeSend | undefined
  // Per account, so bounded by the account count, never by uptime.
  const offered = new Map<string, string>()
  const timers = new Map<string, () => void>()
  const unprobeable = new Map<string, { lifecycleVersion: number; why: "transport" | "models" }>()
  /** Probes of the router's own past their start guard: each holds its account's permit. */
  const inFlight = new Map<string, AbortController>()
  /** Accounts whose next permit is a waiting client's: their probe settled `gave-way`. */
  const gaveWay = new Set<string>()
  // An operator-disabled account is never probed: the switch is the operator's (10.7).
  const probeable = (account: RoutableAccount) => {
    if (account.snapshot.status === "disabled") return false
    const stopped = unprobeable.get(account.id)
    if (stopped?.lifecycleVersion !== account.lifecycleVersion) return true
    const history = deps.health.probeHistory(account.id)
    return (
      stopped.why === "models" &&
      !everyModelRefused(account.snapshot, deps.models, history, deps.billingRule)
    )
  }
  const stopOffers = ({ id, lifecycleVersion }: RoutableAccount, why: "transport" | "models") =>
    unprobeable.set(id, { lifecycleVersion, why })

  const run = async (capability: RecoveryCapability, sender: RecoveryProbeSend) => {
    const id = capability.accountId
    if (!deps.issuing() || deps.available(id)?.permitId !== capability.permitId) return
    const account = deps.readAccount(id)
    const live = deps.access.currentSnapshot(id)
    if (account === undefined || live?.recovery?.generation !== capability.generation) return
    const choice = probeModel(live, deps.models, deps.health.probeHistory(id), deps.billingRule)
    if (choice === undefined) return
    const { model } = choice
    const candidate: Candidate = {
      account: live,
      poolId: null,
      weight: live.weight,
      priority: live.priority,
      order: 0,
      upstreamModel: model,
      halfOpen: true,
      recoveryPermit: true,
    }
    const attempt = deps.access.prepare(account, candidate, deps.quotaSpentThreshold)
    const guard = attempt.beforeUpstreamStart
    if (!attempt.designated || guard === undefined) return
    const observation = deps.health.captureAttempt(id, accountHealthFacts(account))
    let reading: RateLimitSignal | null = null
    let result: RecoveryProbeResult | undefined
    const probe = new AbortController()
    try {
      result = await sender({
        accountId: id,
        model,
        startGuard: async () => {
          guard()
          inFlight.set(id, probe)
        },
        rateLimitSink: (signal) => {
          reading = signal
        },
        signal: probe.signal,
        ...(deps.deadlineMs === undefined ? {} : { deadlineMs: deps.deadlineMs }),
      })
    } finally {
      if (inFlight.get(id) === probe) inFlight.delete(id)
      if (attempt.started()) {
        const { aborted } = probe.signal
        const verdict = settleProbe(deps, account, attempt, observation, choice, result, aborted)
        if (verdict === "unprobeable") modelRefused(account, choice, result)
        if (verdict === "gave-way") gaveWay.add(id)
        deps.health.applyRateLimit(id, reading, deps.now(), observation)
      } else if (result !== undefined) {
        notSent(account, result)
      }
    }
  }

  /**
   * Our own one-line ping was refused as a request (prod 2026-11-05: MiniMax `404 The model
   * "MiniMax-M2" is no longer available`, read as `succeeded`). The endpoint answered, which proves
   * nothing about serving, and it had no other model left to ask.
   */
  const modelRefused = (
    account: RoutableAccount,
    choice: ProbeModel,
    result: RecoveryProbeResult | undefined,
  ) => {
    stopOffers(account, "models")
    deps.log.warn("router recovery probe was refused as a request; settled uncertain", {
      accountId: account.id,
      model: choice.model,
      modelSource: choice.source,
      signal: result?.kind === "answered" ? result.message : undefined,
    })
  }

  const notSent = (account: RoutableAccount, result: RecoveryProbeResult) => {
    if (result.kind === "declined") {
      deps.log.info("router recovery probe declined at admission; nothing sent", {
        accountId: account.id,
      })
      return
    }
    // The guard never ran, so no permit was spent: re-offering would only refuse again.
    stopOffers(account, "transport")
    deps.log.warn("router recovery probe cannot reach this account; client traffic only", {
      accountId: account.id,
      reason: result.kind === "refused" ? result.reason : result.message,
    })
  }

  return {
    /** Wired once the transport exists; until then permits wait for clients as before. */
    attach(next: RecoveryProbeSend): void {
      send = next
    },
    /** Called as a permit installs; idempotent per permit. */
    offer(capability: RecoveryCapability): void {
      const sender = send
      const id = capability.accountId
      const account = deps.readAccount(id)
      if (
        sender === undefined ||
        !deps.issuing() ||
        account === undefined ||
        offered.get(id) === capability.permitId ||
        !probeable(account)
      )
        return
      offered.set(id, capability.permitId)
      timers.get(id)?.()
      const graceMs = gaveWay.delete(id) ? Math.max(deps.graceMs, deps.yieldGraceMs) : deps.graceMs
      const cancel = deps.schedule(() => {
        if (timers.get(id) === cancel) timers.delete(id)
        run(capability, sender).catch((error) =>
          deps.log.warn("router recovery probe failed before a verdict", {
            accountId: id,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      }, graceMs)
      timers.set(id, cancel)
    },
    /**
     * A request this account can serve is waiting: the router's own probe gives its permit back. False
     * when none is on the wire. A probe a client is paying for is never here to abort.
     */
    yieldTo(accountId: string): boolean {
      const probe = inFlight.get(accountId)
      if (probe === undefined) return false
      inFlight.delete(accountId)
      probe.abort()
      deps.log.info("router recovery probe gave way to a waiting request", { accountId })
      return true
    },
    /** Each coordinator tick: request a recovery for every reachable account only a probe can bring back. */
    async reopen(): Promise<void> {
      if (send === undefined || !deps.issuing()) return
      const now = deps.now()
      const due = deps.accounts().filter((account) => {
        const live = deps.access.currentSnapshot(account.id)
        return (
          live !== undefined &&
          recoveryAwaitsProbe(live, now, deps.quotaSpentThreshold) &&
          probeable(account) &&
          probeModel(live, deps.models, deps.health.probeHistory(account.id), deps.billingRule) !==
            undefined
        )
      })
      if (due.length === 0) return
      let reach: Reach
      try {
        reach = await deps.reach()
      } catch (error) {
        deps.log.warn("router recovery reopen skipped: key reach unavailable", {
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      for (const account of due)
        if (reach === "all" || reach.has(account.id))
          deps.access.hint(account.id, "cooldown-expired")
    },
    /** Shutdown signal: no grace timer may fire into a draining process. */
    close(): void {
      for (const cancel of timers.values()) cancel()
      timers.clear()
    },
    forget(accountId: string): void {
      offered.delete(accountId)
      unprobeable.delete(accountId)
      gaveWay.delete(accountId)
      inFlight.delete(accountId)
      timers.get(accountId)?.()
      timers.delete(accountId)
    },
  }
}
