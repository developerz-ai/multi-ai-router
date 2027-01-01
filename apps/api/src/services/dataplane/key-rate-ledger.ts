import { KeyVerificationUnavailableError } from "@multi-ai-router/core"
import type { RightsReply, RightsRequest } from "./key-rate-rights"

const unavailable = () => new KeyVerificationUnavailableError("Shared key admission unavailable")

interface Grant {
  readonly id: string
  readonly count: number
  readonly expires: number
  retainUntil: number
}
interface Policy {
  revision: number
  limit: number
  windowMs: number
  readonly grants: Map<string, Grant>
  readonly buckets: Map<number, number>
}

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
        for (const at of policy.buckets.keys())
          if (at + policy.windowMs <= now) policy.buckets.delete(at)
        if (policy.grants.size === 0 && policy.buckets.size === 0) keys.delete(id)
      }
      let policy = keys.get(request.id)
      if (!policy) {
        if (keys.size >= options.maxKeys) throw unavailable()
        policy = {
          revision: request.revision,
          limit: request.limit,
          windowMs: request.windowMs,
          grants: new Map(),
          buckets: new Map(),
        }
        keys.set(request.id, policy)
      }
      if (request.settle) {
        const prior = policy.grants.get(request.settle.grant)
        if (!prior || request.settle.used > prior.count) throw unavailable()
        // The client synchronously fences the grant before sending this settlement.
        policy.grants.delete(request.settle.grant)
        if (request.settle.used > 0) {
          // Charge each bucket at its latest possible use, never earlier.
          const bucketMs = Math.ceil(policy.windowMs / Math.max(1, options.maxGrants - 1))
          const settledAt = Math.min(now, prior.expires)
          const priorAt = [...policy.buckets.keys()].find(
            (at) =>
              at + policy.windowMs > now &&
              Math.floor(at / bucketMs) === Math.floor(settledAt / bucketMs),
          )
          const used = priorAt === undefined ? 0 : (policy.buckets.get(priorAt) ?? 0)
          if (priorAt !== undefined) policy.buckets.delete(priorAt)
          policy.buckets.set(Math.max(priorAt ?? settledAt, settledAt), used + request.settle.used)
          while (policy.buckets.size > options.maxGrants) {
            const [first, second] = [...policy.buckets.keys()].sort((a, b) => a - b)
            if (first === undefined || second === undefined) break
            policy.buckets.set(
              second,
              (policy.buckets.get(first) ?? 0) + (policy.buckets.get(second) ?? 0),
            )
            policy.buckets.delete(first)
          }
        }
      }
      if (request.revision < policy.revision) throw unavailable()
      const changed = request.limit !== policy.limit || request.windowMs !== policy.windowMs
      if (request.revision === policy.revision && changed) throw unavailable()
      if (request.revision > policy.revision) {
        // Outstanding old rights cannot be recalled over a partition. Wait out their short leases.
        if ([...policy.grants.values()].some((g) => g.expires > now)) throw unavailable()
        policy.revision = request.revision
        policy.limit = request.limit
        policy.windowMs = request.windowMs
        for (const grant of policy.grants.values()) {
          const at = grant.expires
          grant.retainUntil = Math.max(grant.retainUntil, at + policy.windowMs)
        }
      }
      if (policy.grants.has(request.grant) || policy.grants.size >= options.maxGrants)
        throw unavailable()
      let charged = 0
      let uncertain = false
      let reset = now + options.leaseMs
      for (const [at, used] of policy.buckets) {
        if (at + policy.windowMs > now) {
          charged += used
          reset = Math.max(reset, at + policy.windowMs)
        }
      }
      for (const grant of policy.grants.values()) {
        const at = grant.expires
        const count = grant.count
        if (at + policy.windowMs > now && count > 0) {
          charged += count
          uncertain = true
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
