import { KeyVerificationUnavailableError } from "@multi-ai-router/core"
import { z } from "zod"
import type { RateLimitDecision, RateLimitedKey } from "./limits"

const MAX_WINDOW_MS = 86_400_000
export const rightsRequest = z.strictObject({
  version: z.literal(2),
  id: z.uuid(),
  revision: z.int().min(0).max(8_640_000_000_000_000),
  limit: z.int().min(1).max(1_000_000),
  windowMs: z.int().min(1000).max(MAX_WINDOW_MS),
  grant: z.uuid(),
  settle: z.strictObject({ grant: z.uuid(), used: z.int().min(0).max(1_000_000) }).optional(),
  release: z.boolean().optional(),
})
export const rightsReply = z.strictObject({
  grant: z.uuid(),
  count: z.int().min(0).max(1_000_000),
  leaseMs: z.int().min(1).max(60_000),
  retryAfterMs: z
    .int()
    .min(1)
    .max(MAX_WINDOW_MS + 60_000),
  exhausted: z.boolean(),
})
export type RightsRequest = z.output<typeof rightsRequest>
export type RightsReply = z.output<typeof rightsReply>
interface Grant {
  readonly id: string
  readonly count: number
  readonly expires: number
  retainUntil: number
  settled?: { readonly used: number; readonly at: number }
}
interface Policy {
  revision: number
  limit: number
  windowMs: number
  readonly grants: Map<string, Grant>
}
const unavailable = () => new KeyVerificationUnavailableError("Shared key admission unavailable")

/** Unreported rights are charged until their final possible use plus the current window. */
export function createRightsLedger(options: {
  readonly maxKeys: number
  readonly maxGrants: number
  readonly leaseMs: number
  readonly batchSize: number
}) {
  const keys = new Map<string, Policy>()
  return {
    exchange(request: Omit<RightsRequest, "version">, now: number): RightsReply {
      for (const [id, policy] of keys) {
        for (const [grant, value] of policy.grants)
          if (value.retainUntil <= now) policy.grants.delete(grant)
        if (policy.grants.size === 0) keys.delete(id)
      }
      let policy = keys.get(request.id)
      if (!policy) {
        if (keys.size >= options.maxKeys) throw unavailable()
        policy = {
          revision: request.revision,
          limit: request.limit,
          windowMs: request.windowMs,
          grants: new Map(),
        }
        keys.set(request.id, policy)
      }
      if (request.settle) {
        const prior = policy.grants.get(request.settle.grant)
        if (!prior || prior.settled || request.settle.used > prior.count) throw unavailable()
        // The client synchronously fences the grant before sending this settlement.
        prior.settled = { used: request.settle.used, at: now }
        prior.retainUntil =
          request.settle.used === 0 ? Math.max(now, prior.expires) : now + policy.windowMs
      }
      if (request.revision < policy.revision) throw unavailable()
      const changed = request.limit !== policy.limit || request.windowMs !== policy.windowMs
      if (request.revision === policy.revision && changed) throw unavailable()
      if (request.revision > policy.revision) {
        // Outstanding old rights cannot be recalled over a partition. Wait out their short leases.
        if ([...policy.grants.values()].some((g) => !g.settled && g.expires > now))
          throw unavailable()
        policy.revision = request.revision
        policy.limit = request.limit
        policy.windowMs = request.windowMs
        for (const grant of policy.grants.values()) {
          const at = grant.settled?.at ?? grant.expires
          grant.retainUntil = Math.max(grant.retainUntil, at + policy.windowMs)
        }
      }
      if (policy.grants.has(request.grant) || policy.grants.size >= options.maxGrants)
        throw unavailable()
      let charged = 0
      let uncertain = false
      let reset = now + options.leaseMs
      for (const grant of policy.grants.values()) {
        const at = grant.settled?.at ?? grant.expires
        const count = grant.settled?.used ?? grant.count
        if (at + policy.windowMs > now && count > 0) {
          charged += count
          if (!grant.settled) uncertain = true
          reset = Math.max(reset, at + policy.windowMs)
        }
      }
      const count = request.release
        ? 0
        : Math.min(options.batchSize, Math.max(0, policy.limit - charged))
      // Zero grants need no replay record: they convey no usable rights.
      if (count > 0)
        policy.grants.set(request.grant, {
          id: request.grant,
          count,
          expires: now + options.leaseMs,
          retainUntil: now + options.leaseMs + policy.windowMs,
        })
      return {
        grant: request.grant,
        count,
        leaseMs: options.leaseMs,
        retryAfterMs: Math.max(1, reset - now),
        exhausted: count === 0 && !uncertain && charged >= policy.limit,
      }
    },
  }
}

interface Local {
  key: RateLimitedKey
  grant?: RightsReply
  expires: number
  used: number
  demand: boolean
  exhaustedUntil?: number
  touched: number
}

/** check only reads and updates memory. Only refresh/start/stop may perform I/O. */
export function createLocalKeyRights(options: {
  readonly maxKeys: number
  readonly leaseMs: number
  readonly refreshMs: number
  readonly now?: () => number
  readonly exchange: (request: RightsRequest) => Promise<RightsReply>
}) {
  const now = options.now ?? (() => performance.now())
  const keys = new Map<string, Local>()
  let closing = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: Promise<void> | undefined
  const track = (key: RateLimitedKey) => {
    if (closing) throw unavailable()
    let entry = keys.get(key.id)
    if (!entry) {
      if (keys.size >= options.maxKeys) {
        for (const [id, prior] of keys) {
          if (prior.expires <= now() && !prior.grant && now() - prior.touched >= options.leaseMs)
            keys.delete(id)
        }
      }
      if (keys.size >= options.maxKeys) throw unavailable()
      entry = { key, expires: 0, used: 0, demand: true, touched: now() }
      keys.set(key.id, entry)
    } else if ((key.updatedAt?.getTime() ?? 0) >= (entry.key.updatedAt?.getTime() ?? 0)) {
      if (
        key.updatedAt?.getTime() !== entry.key.updatedAt?.getTime() ||
        key.rateLimitRequests !== entry.key.rateLimitRequests ||
        key.rateLimitWindowSeconds !== entry.key.rateLimitWindowSeconds
      ) {
        entry.expires = 0
        entry.exhaustedUntil = undefined
        entry.key = key
      }
    } else {
      throw unavailable()
    }
    return entry
  }
  const refresh = () => {
    pending ??= (async () => {
      // Bounded by maxKeys, one envelope in flight; never an unbounded Promise.all.
      for (const entry of keys.values()) {
        const grant = entry.grant
        const used = entry.used
        const wanted = entry.demand && !closing
        entry.grant = undefined
        entry.used = 0
        entry.exhaustedUntil = undefined
        entry.demand = false
        const sent = now()
        const policyKey = entry.key
        try {
          const reply = await options.exchange({
            version: 2,
            id: entry.key.id,
            revision: entry.key.updatedAt?.getTime() ?? 0,
            limit: entry.key.rateLimitRequests ?? 1,
            windowMs: (entry.key.rateLimitWindowSeconds ?? 1) * 1000,
            grant: crypto.randomUUID(),
            release: !wanted,
            ...(grant && grant.count > 0 ? { settle: { grant: grant.grant, used } } : {}),
          })
          // Anchor to send time, not receive time. A delayed response never extends the fence.
          const expires = sent + Math.min(options.leaseMs, reply.leaseMs)
          if (!closing && entry.key === policyKey && now() < expires) {
            entry.grant = reply.count > 0 ? reply : undefined
            entry.expires = expires
            if (wanted && reply.exhausted) entry.exhaustedUntil = sent + reply.retryAfterMs
          }
        } catch {
          // A lost settlement/grant remains charged remotely; there is no replay or local fallback.
        }
      }
    })().finally(() => {
      pending = undefined
    })
    return pending
  }
  const schedule = () => {
    if (closing) return
    timer = setTimeout(() => {
      void refresh().finally(schedule)
    }, options.refreshMs)
  }
  return {
    track: (key: RateLimitedKey): void => {
      track(key)
    },
    check(key: RateLimitedKey): RateLimitDecision {
      if (closing) throw unavailable()
      const entry = track(key)
      entry.demand = true
      entry.touched = now()
      const at = now()
      if (entry.grant && at < entry.expires && entry.used < entry.grant.count) {
        entry.used++
        return { allowed: true }
      }
      if (entry.exhaustedUntil && at < entry.expires && entry.exhaustedUntil > at) {
        const retryAfterSeconds = Math.max(1, Math.ceil((entry.exhaustedUntil - at) / 1000))
        return {
          allowed: false,
          retryAfterSeconds,
          resetsAt: new Date(Date.now() + retryAfterSeconds * 1000),
        }
      }
      throw unavailable()
    },
    refresh,
    async start() {
      await refresh()
      schedule()
    },
    async stop() {
      closing = true
      clearTimeout(timer)
      await pending
      await refresh()
    },
  }
}
