import { randomUUID } from "node:crypto"
import { describeError } from "@multi-ai-router/core"
import type { AccountReplicaLeaseRepository } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { UpstreamAdmissionRefused } from "../upstream-admission"
import { createLeaseClock } from "./replica-clock"
import { validateReplicaLeasePolicy } from "./replica-lease-policy"
import type {
  ReplicaAttachment,
  ReplicaGenerationHandle,
  ReplicaLeaseConfig,
  ReplicaLeaseEntry,
} from "./replica-lease-types"
import { releaseAccounts } from "./replica-release"
import { createStartupLatch } from "./replica-startup"
import { createStorageGate } from "./replica-storage-gate"

export type {
  ReplicaAttachment,
  ReplicaGenerationHandle,
  ReplicaLeaseConfig,
  StartupOwnership,
} from "./replica-lease-types"

export function createReplicaLeaseManager(
  repository: AccountReplicaLeaseRepository,
  storage: ReplicaAttachment,
  config: ReplicaLeaseConfig,
  clock: () => number = () => performance.now(),
  quiesceAccount: (id: string) => Promise<void> = async () => {
    throw new Error("account handoff drain unavailable")
  },
  logger?: Pick<Logger, "info" | "warn" | "error">,
) {
  const safetyMarginMs = validateReplicaLeasePolicy(config)
  const owner = randomUUID()
  const entries = new Map<string, ReplicaLeaseEntry>()
  const pending = new Map<string, Promise<ReplicaGenerationHandle | undefined>>()
  /** Accounts handed to a successor, claimed back only when its row lapses and never by asking: two
   *  live replicas asking each other would trade one lease forever. */
  const yielded = new Set<string>()
  const storageGate = createStorageGate(storage, logger)
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let renewing: Promise<void> | undefined
  const { now, valid, watchDeadline } = createLeaseClock(clock, entries)
  let cursor = 0
  const eligible = (id: string) => entries.get(id)?.handle.valid() ?? false
  let leasedElsewhere = false
  const startup = createStartupLatch(
    eligible,
    () => (storageGate.heldElsewhere() ? "volume" : leasedElsewhere ? "lease" : undefined),
    { withinMs: config.ownerWaitMs ?? 0, clock },
  )
  async function acquire(
    id: string,
    provision = false,
  ): Promise<ReplicaGenerationHandle | undefined> {
    if (closed) return undefined
    const existing = entries.get(id)
    if (existing) {
      if (existing.ready && !existing.draining && valid(existing)) return existing.handle
      if (existing.finalizing || valid(existing) || now() < existing.standDownUntil)
        return undefined
      // Retained handles stay aborted. Storage must independently drain and fence their writers.
      // A drained entry leaves too, or a successor that died would keep the account out for good.
      entries.delete(id)
    }
    if (storage.prepare && !(await storageGate.held())) return undefined
    const started = now()
    // Shutdown may have begun meanwhile; a row claimed now would sit leased until it expired.
    if (closed || !Number.isFinite(started)) return undefined
    const row = await repository.acquire(id, owner, config.ttlMs)
    if (!row) {
      // On a volume only one process can hold, whoever has the row has left the volume already.
      leasedElsewhere ||= storage.prepare !== undefined
      // The incumbent is still alive. Ask it to drain voluntarily so a rollout does not have to
      // wait for TTL expiry or for Kubernetes to terminate it first. A refused request is a
      // no-op: expiry, a released row, or a newer successor already owns the decision.
      if (!closed && !entries.has(id) && !yielded.has(id))
        await repository.requestHandoff(id, owner).catch(() => false)
      return undefined
    }
    const abort = new AbortController()
    const token = { accountId: id, owner, generation: row.generation }
    const handle: ReplicaGenerationHandle = {
      ...token,
      signal: abort.signal,
      valid: () => entry.ready && !entry.draining && valid(entry),
      assert() {
        if (!handle.valid())
          throw new UpstreamAdmissionRefused("account replica ownership unavailable")
      },
      remainingMs: () => (valid(entry) ? Math.max(0, entry.deadline - now()) : 0),
    }
    const entry: ReplicaLeaseEntry = {
      handle,
      abort,
      deadline: started + config.ttlMs - safetyMarginMs,
      ready: false,
      draining: false,
      quiesced: false,
      finalizing: false,
      standDownUntil: 0,
    }
    entries.set(id, entry)
    if (closed || !valid(entry)) {
      abort.abort()
      return undefined
    }
    watchDeadline(entry)
    try {
      if (provision && row.storageIdentity === null) {
        if (!storage.provisionNew) throw new Error("new account storage authority unavailable")
        await storage.provisionNew(token)
      } else await storage.attach(token, row.storageIdentity)
      if (closed || !valid(entry)) {
        abort.abort()
        return undefined
      }
      if (!(await repository.ready(token, storage.identity)) || closed || !valid(entry)) {
        abort.abort()
        return undefined
      }
      entry.ready = true
      if (yielded.delete(id))
        logger?.info("account lease regained after handoff", { accountId: id })
      return handle
    } catch (error) {
      abort.abort()
      logger?.warn("account lease acquired but its storage did not attach", {
        accountId: id,
        error: describeError(error, 200),
      })
      return undefined
    }
  }
  const ensure = (id: string, provision = false) => {
    const running = pending.get(id)
    if (running) return running
    const result = acquire(id, provision)
      .catch(() => undefined)
      .finally(() => pending.delete(id))
    pending.set(id, result)
    return result
  }
  /**
   * Gracefully retire one entry because another incarnation asked for its account. Admission
   * closes for that account first, then the lease is drained and released so the successor's next
   * acquire succeeds. Nothing here waits for a signal from Kubernetes.
   */
  async function honorHandoff(entry: ReplicaLeaseEntry) {
    if (entry.finalizing) return
    entry.finalizing = true
    // Closing admission first stops new login/refresh scopes; the existing ones hold the same
    // generation handle and finish under the incumbent's fencing while heartbeats continue.
    entry.draining = true
    try {
      if (!entry.quiesced) {
        await quiesceAccount(entry.handle.accountId)
        entry.quiesced = true
      }
      if (valid(entry) && (await repository.drain(entry.handle))) {
        if (await repository.release(entry.handle)) {
          entry.standDownUntil = now() + config.ttlMs
          yielded.add(entry.handle.accountId)
          entry.abort.abort()
          logger?.info("account lease handed to a successor", {
            accountId: entry.handle.accountId,
          })
        }
      }
    } catch {
      // The deadline remains the authority if the database is unreachable; the next beat or the
      // expiry ends the lease. Never release on an unanswered failure.
    } finally {
      entry.finalizing = false
    }
  }
  async function heartbeat() {
    for (const entry of entries.values()) {
      if (!valid(entry)) continue
      const started = now()
      try {
        const accepted = await repository.heartbeat(entry.handle, config.ttlMs)
        // Never resurrect authority if the old deadline elapsed during the round trip.
        if (!accepted || !valid(entry)) entry.abort.abort()
        else entry.deadline = started + config.ttlMs - safetyMarginMs
      } catch {
        // An error says nothing about who holds the row. The deadline this replica already earned
        // stands and is what ends its authority; the next beat renews or the clock aborts. Only an
        // answered refusal ends it early. Cutting here failed every stream of the Account over one
        // dropped query, then waited out a row this same owner still held.
        valid(entry)
      }
      // Check for a successor after renewing: an extra round trip before the heartbeat would
      // shift the renewal margin measured at the start of this beat. A leaving process gives its
      // accounts back by itself (`handOver`), cutting nothing.
      if (closed || !valid(entry)) continue
      if (entry.draining) {
        void honorHandoff(entry)
      } else {
        const handoff = await repository.handoffOf(entry.handle).catch(() => undefined)
        if (
          handoff &&
          handoff.owner !== owner &&
          entries.get(entry.handle.accountId) === entry &&
          valid(entry)
        )
          void honorHandoff(entry)
      }
    }
  }
  const renew = () => {
    if (renewing) return renewing
    renewing = heartbeat().finally(() => {
      renewing = undefined
    })
    return renewing
  }
  const schedule = () => {
    timer = setTimeout(() => {
      void renew().finally(() => {
        if (timer !== undefined) schedule()
      })
    }, config.heartbeatMs)
  }
  const closeAdmission = () => {
    closed = true
    for (const entry of entries.values()) entry.draining = true
  }
  const handOver = async (
    ended: (id: string) => Promise<void>,
    which: (id: string) => boolean = () => true,
  ) => {
    closed = true
    await Promise.all(pending.values())
    const meant = [...entries.values()].filter((entry) => which(entry.handle.accountId))
    return releaseAccounts(meant, ended, { repository, valid, logger })
  }
  return {
    owner,
    ensure,
    renew,
    eligible,
    trackStartupAccounts: startup.track,
    startupOwnership: startup.ownership,
    /** Accounts not owned here are on their way from the process before this one. */
    arriving: startup.arriving,
    /** Non-throwing counterpart to `handle`: a caller gating a login needs absence, not an exception. */
    token(id: string) {
      const handle = entries.get(id)?.handle
      return handle?.valid() ? handle : undefined
    },
    handle(id: string) {
      const handle = entries.get(id)?.handle
      if (!handle?.valid())
        throw new UpstreamAdmissionRefused("account replica ownership unavailable")
      return handle
    },
    async reconcile(ids: readonly string[]) {
      if (!ids.length) return
      if (cursor >= ids.length) cursor = 0
      const selected = ids.slice(cursor, cursor + config.batchSize)
      cursor += selected.length
      for (const id of selected) await ensure(id)
    },
    start() {
      if (timer === undefined && !closed) schedule()
    },
    closeAdmission,
    /**
     * Takes nothing new and gives accounts back, each once `ended` resolves for it. Answers with
     * those it kept, renewed until `stop`. `which` names the ones meant; every one by default.
     */
    handOver,
    /** The end of every lease here: `handOver`, and what it kept is abandoned to its deadline. */
    async stop(ended: (id: string) => Promise<void>) {
      closeAdmission()
      try {
        const kept = await handOver(ended)
        if (kept.length > 0)
          throw new Error(`leases of uncertain accounts kept: ${kept.join(", ")}`)
      } finally {
        clearTimeout(timer)
        timer = undefined
        for (const entry of entries.values()) entry.abort.abort()
      }
    },
  }
}
export type ReplicaLeaseManager = ReturnType<typeof createReplicaLeaseManager>
