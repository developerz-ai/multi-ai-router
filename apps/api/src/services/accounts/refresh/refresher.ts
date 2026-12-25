import type { AccountRepository, AccountRow, CredentialRefreshLock } from "@multi-ai-router/db"
import type { Logger } from "../../../logging/logger"
import { httpDriver } from "../../../providers"
import type { AuditRecorder } from "../../admin/audit"
import { runWithAuditContext, systemAuditContext } from "../../admin/audit-context"
import { createRefreshCoherence } from "./coherence"
import { defaultSchedule, drainRefreshWork } from "./drain"
import { type RefreshExchangeDeps, type RefreshOutcome, refreshCredential } from "./exchange"
import {
  type RefreshExpectation as Expectation,
  eligible,
  expectation,
  matches,
  type RefreshFlightObservation,
  type RefreshTimerState as Timing,
} from "./identity"
import { createRefreshSafety, refreshErrorLogger } from "./safety"
import { refreshDueAt } from "./schedule"
import { createRefreshSettle } from "./settle"
import { createRefreshTimers } from "./timers"

export type { CredentialRefreshConfig, CredentialRefresher } from "./types"

import type { CredentialRefreshConfig, CredentialRefresher } from "./types"
export interface CredentialRefresherDeps extends Omit<RefreshExchangeDeps, "timeoutMs"> {
  readonly accounts: Pick<
    AccountRepository,
    | "list"
    | "findById"
    | "saveRefreshedCredential"
    | "reviveRefreshedCredential"
    | "spendAuthRefresh"
    | "releaseAuthRefresh"
    | "transitionObservedStatus"
  >
  readonly refreshLock: Pick<CredentialRefreshLock, "tryRun">
  readonly refreshCatalogAfterMutation: () => Promise<void>
  readonly audit: AuditRecorder
  readonly logger: Logger
  readonly config: CredentialRefreshConfig
  readonly schedule?: (run: () => void, delayMs: number) => () => void
}

/** The caller every refresh flight's audit rows name. */
const REFRESHER_AUDIT_CONTEXT = systemAuditContext("credential-refresher")

export function createCredentialRefresher(deps: CredentialRefresherDeps): CredentialRefresher {
  const timings = new Map<string, Timing>()
  const flights = new Map<string, Promise<RefreshOutcome>>()
  const reads = new Map<string, number>()
  const schedule = deps.schedule ?? defaultSchedule
  const exchange = { ...deps, timeoutMs: deps.config.timeoutMs }
  /** From `stop`: no request is sent any more. One already sent is still answered and saved. */
  let shutdown = new AbortController()
  /** From the end of the drain: what is still on the wire is given up. */
  let abandon = new AbortController()
  const abandoned = () => abandon.signal.aborted
  let readVersion = 0
  let stopped = false
  let stopping: Promise<void> | undefined

  const forget = (id: string): void => {
    disarm(id)
    timings.delete(id)
  }
  const log = refreshErrorLogger(deps.logger)
  const coherence = createRefreshCoherence({
    refresh: deps.refreshCatalogAfterMutation,
    schedule,
    minDelayMs: deps.config.minDelayMs,
    onError: (error) => log("routing catalog refresh failed after credential mutation", error),
  })
  const barrier = coherence.changed
  const timers = createRefreshTimers({
    schedule,
    now: deps.now,
    stopped: () => stopped,
    timing: (id) => timings.get(id),
    due: (id, timing) => {
      void run(id, timing).catch((error) => log("credential refresh raised", error, id))
    },
  })
  const { disarm, armAt, defer } = timers
  const safety = createRefreshSafety({
    timings,
    armAt,
    disarm,
    now: deps.now,
    minDelayMs: deps.config.minDelayMs,
    log,
    barrier,
    abandoned,
  })
  const apply = createRefreshSettle({
    ...deps,
    timings,
    barrier,
    defer,
    disarm,
    abandoned,
  })
  // A parked account's stored expiry is what failed it: its one attempt is due now, not then.
  const dueAtMs = (row: AccountRow, expiresAt: Date): number =>
    row.status === "needs_reauth"
      ? deps.now().getTime() + deps.config.minDelayMs
      : refreshDueAt(expiresAt, deps.now(), deps.config).getTime()
  const armFor = (row: AccountRow, settling = false): void => {
    const expiresAt = row.tokenExpiresAt ?? (row.status === "needs_reauth" ? deps.now() : null)
    if (safety.blocked(row) || !eligible(row) || expiresAt === null) {
      forget(row.id)
      return
    }
    const held = timings.get(row.id)
    if (held !== undefined && matches(held, row)) {
      held.lifecycleVersion = row.lifecycleVersion
      if (held.pausedLifecycleVersion !== undefined) {
        if (held.pausedLifecycleVersion === row.lifecycleVersion) {
          disarm(row.id)
          return
        }
        delete held.pausedLifecycleVersion
        held.attempts = 0
        held.dueAtMs = Math.max(held.dueAtMs, deps.now().getTime() + deps.config.minDelayMs)
      }
      if (!timers.has(row.id) && (settling || !flights.has(row.id))) armAt(row.id, held)
      return
    }
    const timing: Timing = {
      ...expectation(row),
      attempts: 0,
      lifecycleVersion: row.lifecycleVersion,
      dueAtMs: dueAtMs(row, expiresAt),
    }
    timings.set(row.id, timing)
    armAt(row.id, timing)
  }
  const sync = async (id: string, settling = false): Promise<void> => {
    const version = ++readVersion
    reads.set(id, version)
    try {
      const row = await deps.accounts.findById(id)
      if (reads.get(id) !== version || stopped) return
      if (row === undefined) {
        safety.deleted(id)
        forget(id)
      } else armFor(row, settling)
    } catch (error) {
      if (reads.get(id) === version && !stopped && !timers.has(id)) safety.retryHeld(id)
      log("could not reconcile credential refresh timer", error, id)
    } finally {
      if (reads.get(id) === version) reads.delete(id)
    }
  }
  const attempt = async (
    id: string,
    expected: Expectation,
    signal: AbortSignal,
    observation: RefreshFlightObservation,
  ): Promise<RefreshOutcome> => {
    // Not `signal`: an issuer takes a refresh token once, so a request cut on the wire can have
    // spent the login while the answer that replaces it is thrown away.
    const locked = await deps.refreshLock.tryRun(id, abandon.signal, async (lockSignal) => {
      const row = await deps.accounts.findById(id)
      if (signal.aborted || lockSignal.aborted)
        return { kind: "skipped", reason: "aborted" } as const
      if (row === undefined) return { kind: "skipped", reason: "unknown-account" } as const
      if (safety.blocked(row)) return { kind: "skipped", reason: "not-refreshable", row } as const
      if (!matches(expected, row)) return { kind: "skipped", reason: "superseded", row } as const
      const flow = httpDriver(row.provider)?.oauth
      if (flow === undefined || !eligible(row))
        return { kind: "skipped", reason: "not-refreshable", row } as const
      observation.row = row
      observation.exchangeStarted = true
      const outcome = await refreshCredential(exchange, row, flow, lockSignal)
      observation.exchangeFinished = true
      return outcome
    })
    return apply(
      id,
      locked.acquired ? locked.value : { kind: "skipped", reason: locked.reason },
      expected,
      signal,
    )
  }
  const run = (id: string, expected?: Expectation): Promise<RefreshOutcome> => {
    if (stopped) return Promise.resolve({ kind: "skipped", reason: "aborted" })
    const existing = flights.get(id)
    if (existing !== undefined) return existing
    const signal = shutdown.signal
    const observation: RefreshFlightObservation = { exchangeStarted: false }
    let requested = expected
    // The system's work, whoever started it: a flight is shared by every caller that joins it and
    // re-arms timers that fire long after any request is gone, so it must never carry the context of
    // the request that happened to start it (multi-ai-router#453).
    const flight: Promise<RefreshOutcome> = runWithAuditContext(REFRESHER_AUDIT_CONTEXT, () =>
      (async (): Promise<RefreshOutcome> => {
        const row = expected === undefined ? await deps.accounts.findById(id) : undefined
        if (signal.aborted) return { kind: "skipped", reason: "aborted" }
        if (expected === undefined && row === undefined)
          return { kind: "skipped", reason: "unknown-account" }
        if (row !== undefined) {
          armFor(row)
          requested = expectation(row)
        }
        return attempt(id, requested ?? expectation(row as AccountRow), signal, observation)
      })()
        .catch(async (error) => {
          await safety.failed(id, requested, observation, signal.aborted, error)
          throw error
        })
        .finally(async () => {
          try {
            if (!signal.aborted) await sync(id, true)
          } finally {
            if (flights.get(id) === flight) {
              flights.delete(id)
              if (!stopped && !timers.has(id)) safety.retryHeld(id)
            }
          }
        }),
    )
    flights.set(id, flight)
    return flight
  }
  return {
    start: async () => {
      if (stopping !== undefined) await stopping
      if (flights.size > 0)
        throw new Error("cannot restart while abandoned refresh work is pending")
      if (stopped) {
        shutdown = new AbortController()
        abandon = new AbortController()
        stopped = false
      }
      coherence.start()
      const rows = await deps.accounts.list()
      if (stopped) return
      for (const row of rows) armFor(row)
    },
    stop: () => {
      if (stopping !== undefined) return stopping
      if (stopped && abandoned()) return Promise.resolve()
      stopped = true
      shutdown.abort()
      coherence.stopTimers()
      timers.clear()
      timings.clear()
      const draining = Promise.allSettled([...flights.values()]).then(() => coherence.drain())
      stopping = drainRefreshWork(
        draining,
        deps.config.shutdownDrainMs ?? deps.config.timeoutMs,
        schedule,
      )
        .then((complete) => {
          if (!complete) {
            abandon.abort()
            deps.logger.warn("credential refresh drain timed out; grant persistence is uncertain", {
              component: "account-refresher",
              flights: flights.size,
            })
          }
        })
        .finally(() => {
          stopping = undefined
        })
      return stopping
    },
    sync,
    refreshNow: (id) => run(id),
    retryParked: async (id) => {
      const row = await deps.accounts.findById(id)
      if (
        row?.status !== "needs_reauth" ||
        row.authMaterial === null ||
        httpDriver(row.provider)?.oauth === undefined
      )
        return { kind: "skipped", reason: "not-refreshable" }
      await deps.accounts.releaseAuthRefresh({
        id,
        expectedAuthMaterial: row.authMaterial,
        now: deps.now(),
      })
      return run(id)
    },
  }
}
