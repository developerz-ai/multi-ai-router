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
export { createRightsLedger } from "./key-rate-ledger"

const unavailable = () => new KeyVerificationUnavailableError("Shared key admission unavailable")

interface Local {
  key: RateLimitedKey
  readonly grants: { reply: RightsReply; expires: number; used: number }[]
  expires: number
  demand: boolean
  exhaustedUntil?: number
  retry?: { after: number; delay: number }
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
          if (
            prior.expires <= now() &&
            prior.grants.length === 0 &&
            now() - prior.touched >= options.leaseMs
          )
            keys.delete(id)
        }
      }
      if (keys.size >= options.maxKeys) throw unavailable()
      entry = { key, grants: [], expires: 0, demand: true, touched: now() }
      keys.set(key.id, entry)
    } else if ((key.updatedAt?.getTime() ?? 0) >= (entry.key.updatedAt?.getTime() ?? 0)) {
      if (
        key.updatedAt?.getTime() !== entry.key.updatedAt?.getTime() ||
        key.rateLimitRequests !== entry.key.rateLimitRequests ||
        key.rateLimitWindowSeconds !== entry.key.rateLimitWindowSeconds
      ) {
        entry.expires = 0
        for (const grant of entry.grants) grant.expires = 0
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
      const deadline = now() + options.leaseMs / 2
      const entries = [...keys.values()]
      let index = 0
      const pump = async () => {
        while (index < entries.length && (closing || now() < deadline)) {
          const entry = entries[index++]
          if (!entry) continue
          // Move visited entries behind deferred ones so a duration cap cannot starve them.
          keys.delete(entry.key.id)
          keys.set(entry.key.id, entry)
          const at = now()
          if (at - entry.touched >= options.leaseMs) entry.demand = false
          if (!closing && entry.retry && at < entry.retry.after) continue
          if (closing) for (const grant of entry.grants) grant.expires = 0
          const retired = entry.grants.findIndex(
            (g) => g.expires <= now() || g.used === g.reply.count,
          )
          const live = entry.grants.filter((g) => g.expires > now() && g.used < g.reply.count)
          if (retired < 0 && live.length >= 2 && !closing) continue
          if (
            retired < 0 &&
            live.some(
              (g) =>
                g.expires - now() > options.refreshMs * 2 &&
                g.reply.count - g.used > g.reply.count / 4,
            )
          )
            continue
          if (!closing && entry.exhaustedUntil && entry.expires > now() && retired < 0) continue
          const wanted =
            !closing &&
            (entry.demand || (entry.grants.length > 0 && at - entry.touched < options.leaseMs))
          if (!wanted && retired < 0) continue
          // Only fenced rights can be settled. Live rights remain usable during the round trip.
          const grant = retired < 0 ? undefined : entry.grants.splice(retired, 1)[0]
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
              ...(grant ? { settle: { grant: grant.reply.grant, used: grant.used } } : {}),
            })
            entry.retry = undefined
            // Anchor to send time, not receive time. A delayed response never extends the fence.
            const expires = sent + Math.min(options.leaseMs, reply.leaseMs)
            const valid = !closing && entry.key === policyKey && now() < expires
            if (reply.count > 0 && wanted)
              entry.grants.push({ reply, used: 0, expires: valid ? expires : 0 })
            if (valid) {
              entry.expires = expires
              entry.exhaustedUntil =
                wanted && reply.exhausted ? sent + reply.retryAfterMs : undefined
            }
          } catch {
            // A lost settlement/grant remains charged remotely; there is no replay or local fallback.
            const delay = Math.min(
              (entry.retry?.delay ?? options.refreshMs) * 2,
              Math.max(options.refreshMs, options.leaseMs),
            )
            entry.retry = { after: now() + delay, delay }
            entry.demand ||= wanted
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(16, entries.length) }, pump))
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
      const grant = entry.grants.find((g) => at < g.expires && g.used < g.reply.count)
      if (grant) {
        grant.used++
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
      while ([...keys.values()].some((entry) => entry.grants.length > 0)) await refresh()
    },
  }
}
