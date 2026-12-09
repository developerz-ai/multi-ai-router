import { randomUUID } from "node:crypto"
import type { AccountReplicaLeaseRepository } from "@multi-ai-router/db"
import { UpstreamAdmissionRefused } from "../upstream-admission"
import type {
  ReplicaAttachment,
  ReplicaGenerationHandle,
  ReplicaLeaseConfig,
  StartupOwnership,
} from "./replica-lease-types"

export type {
  ReplicaAttachment,
  ReplicaGenerationHandle,
  ReplicaLeaseConfig,
  StartupOwnership,
} from "./replica-lease-types"

interface Entry {
  handle: ReplicaGenerationHandle
  abort: AbortController
  deadline: number
  ready: boolean
  draining: boolean
}

export function createReplicaLeaseManager(
  repository: AccountReplicaLeaseRepository,
  storage: ReplicaAttachment,
  config: ReplicaLeaseConfig,
  clock: () => number = () => performance.now(),
  quiesceAccount: (id: string) => Promise<void> = async () => {
    throw new Error("account handoff drain unavailable")
  },
) {
  const safetyMarginMs = config.safetyMarginMs ?? 0
  if (
    !Number.isInteger(config.ttlMs) ||
    config.ttlMs < 100 ||
    config.ttlMs > 300_000 ||
    !Number.isInteger(config.heartbeatMs) ||
    config.heartbeatMs < 1 ||
    !Number.isInteger(safetyMarginMs) ||
    safetyMarginMs < 0 ||
    config.heartbeatMs * 3 + safetyMarginMs >= config.ttlMs ||
    !Number.isInteger(config.batchSize) ||
    config.batchSize < 1 ||
    config.batchSize > 1024
  )
    throw new RangeError("invalid replica lease policy")
  const owner = randomUUID()
  const entries = new Map<string, Entry>()
  const pending = new Map<string, Promise<ReplicaGenerationHandle | undefined>>()
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let renewing: Promise<void> | undefined
  let lastClock = clock()
  let clockFailed = !Number.isFinite(lastClock)
  let cursor = 0
  let expectedAccounts: readonly string[] = []
  let startupComplete = false
  const now = () => {
    const value = clock()
    if (clockFailed || !Number.isFinite(value) || value < lastClock) {
      clockFailed = true
      for (const entry of entries.values()) entry.abort.abort()
      return Number.POSITIVE_INFINITY
    }
    lastClock = value
    return value
  }
  const valid = (entry: Entry) => {
    if (now() >= entry.deadline) entry.abort.abort()
    return !entry.abort.signal.aborted
  }
  /**
   * Ends authority at the deadline, not at the next thing to ask: in-flight fetches hold only the
   * signal, and a heartbeat that fails or hangs asks nothing. One timer per entry; a renewal only
   * moves the deadline, so firing early re-arms. Every end of the entry aborts, which clears it.
   */
  const watchDeadline = (entry: Entry) => {
    let deadline: ReturnType<typeof setTimeout>
    const check = () => {
      if (!valid(entry)) return
      deadline = setTimeout(check, Math.max(1, Math.ceil(entry.deadline - lastClock)))
      deadline.unref?.()
    }
    entry.abort.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true })
    check()
  }
  async function acquire(
    id: string,
    provision = false,
  ): Promise<ReplicaGenerationHandle | undefined> {
    if (closed) return undefined
    const existing = entries.get(id)
    if (existing) {
      if (existing.ready && !existing.draining && valid(existing)) return existing.handle
      if (existing.draining || valid(existing)) return undefined
      // Retained handles stay aborted. Storage must independently drain and fence their writers.
      entries.delete(id)
    }
    const started = now()
    if (!Number.isFinite(started)) return undefined
    const row = await repository.acquire(id, owner, config.ttlMs)
    if (!row) {
      // The incumbent is still alive. Ask it to drain voluntarily so a rollout does not have to
      // wait for TTL expiry or for Kubernetes to terminate it first. A refused request is a
      // no-op: expiry, a released row, or a newer successor already owns the decision.
      if (!closed && !entries.has(id)) await repository.requestHandoff(id, owner).catch(() => false)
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
    const entry: Entry = {
      handle,
      abort,
      deadline: started + config.ttlMs - safetyMarginMs,
      ready: false,
      draining: false,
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
      if (
        !startupComplete &&
        expectedAccounts.length > 0 &&
        expectedAccounts.every((account) => entries.get(account)?.handle.valid())
      ) {
        startupComplete = true
        expectedAccounts = []
      }
      return handle
    } catch {
      abort.abort()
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
  async function honorHandoff(entry: Entry, successor: string) {
    // Closing admission first stops new login/refresh scopes; the existing ones hold the same
    // generation handle and finish under the incumbent's fencing while heartbeats continue.
    entry.draining = true
    try {
      await quiesceAccount(entry.handle.accountId)
      if (valid(entry) && (await repository.drain(entry.handle))) {
        // clearHandoff still needs authority, so clear while draining before release revokes it.
        // acquire() also clears on takeover, so a missed clear here cannot strand the marker.
        await repository.clearHandoff(entry.handle, successor)
        await repository.release(entry.handle)
        entry.abort.abort()
      }
    } catch {
      // The deadline remains the authority if the database is unreachable; the next beat or the
      // expiry ends the lease. Never release on an unanswered failure.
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
      // shift the renewal margin measured at the start of this beat.
      if (valid(entry) && !entry.draining) {
        const handoff = await repository.handoffOf(entry.handle).catch(() => undefined)
        if (handoff && handoff.owner !== owner) void honorHandoff(entry, handoff.owner)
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
  return {
    owner,
    ensure,
    renew,
    eligible: (id: string) => entries.get(id)?.handle.valid() ?? false,
    /** Which config-dir accounts startup must own before this replica takes traffic. */
    trackStartupAccounts(ids: readonly string[]) {
      if (!startupComplete) expectedAccounts = [...ids]
    },
    /**
     * Never rewinds. A replica with no config-dir accounts is immediately ready; one that has
     * owned every account it knows about is ready even while it is handing them to a successor.
     */
    startupOwnership(): StartupOwnership {
      if (startupComplete) return "acquired"
      if (expectedAccounts.length === 0) {
        startupComplete = true
        return "none"
      }
      if (expectedAccounts.every((id) => entries.get(id)?.handle.valid())) {
        startupComplete = true
        expectedAccounts = []
        return "acquired"
      }
      return "pending"
    },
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
    closeAdmission() {
      closed = true
      for (const entry of entries.values()) entry.draining = true
    },
    async stop(quiesce: () => Promise<void>) {
      closed = true
      for (const entry of entries.values()) entry.draining = true
      // Renewals remain active until all pending attachment and operation scopes have retired.
      try {
        await Promise.all(pending.values())
        await quiesce()
        await renewing
        for (const entry of entries.values()) {
          if (valid(entry) && (await repository.drain(entry.handle)))
            await repository.release(entry.handle)
        }
      } finally {
        clearTimeout(timer)
        timer = undefined
        for (const entry of entries.values()) entry.abort.abort()
      }
    },
  }
}
export type ReplicaLeaseManager = ReturnType<typeof createReplicaLeaseManager>
