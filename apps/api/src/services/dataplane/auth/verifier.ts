import { createHash } from "node:crypto"
import {
  KeyRevokedError,
  KeyVerificationUnavailableError,
  routerKeyDisplayPrefix,
} from "@multi-ai-router/core"
import { timingSafeEqualStrings } from "../../admin-auth"
import type { CredentialCipher } from "../../crypto/cipher"
import type { KeyScopeSnapshot } from "../../routing"
import { createTtlCache } from "./cache"
import type { RouterKeyCacheOptions } from "./cache-options"
import type { KeyCandidate, KeyCandidateLoader } from "./scope"

export type { RouterKeyCacheOptions } from "./cache-options"

/**
 * Router key verification.
 *
 * The path, exactly as `04-api-keys-and-access.md#verification-path` states it:
 *
 *     presented key -> indexed lookup by display prefix -> decrypt -> constant-time compare
 *                   -> revoked / expired check -> resolved scope
 *
 * Keys are **encrypted, not hashed**, because the operator must be able to look one up again
 * without rotating it — which is why verification decrypts and compares rather than hashing the
 * presentation. The compare is constant-time; the prefix index narrows the candidate rows, it
 * never decides.
 *
 * **Verified keys are cached in memory.** The performance budget forbids a database round trip per
 * request, so a hit costs a digest and a map lookup and a miss costs one indexed query (prefix
 * row and scope targets together, `repositoryCandidateLoader`). Failures are cached too, on a
 * shorter TTL and in a cache of their own: a spray of unknown keys can neither evict a verified key
 * nor queue more than `maxPendingLoads` lookups on the pool the rest of the router shares. Re-checks
 * of a key already verified have a ceiling of their own, the same size: sharing one would let that
 * spray keep a key revoked on another replica served stale.
 *
 * **A warm key never waits on the database.** Past `refreshAheadFraction` of its TTL a hit is
 * answered from memory and one background reload starts; only a key whose TTL ran out with no
 * reload landed waits. If that reload fails on a store error (Postgres restarting), or every re-check
 * slot is taken, the last verified copy is served for up to `staleOnErrorMs` past its TTL; with
 * nothing to serve it is a typed `503` + `Retry-After`, never a `500` (prod 2026-10-31: 52 of them).
 *
 * Revocation is immediate for new requests, which a TTL alone cannot deliver — the admin plane
 * calls {@link RouterKeyVerifier.invalidate} when it revokes or edits a key. In-flight requests
 * finish either way: the router never tears down a stream mid-response.
 */

export interface VerifiedKey {
  readonly id: string
  readonly name: string
  /** The clear, indexed display prefix. Safe to log; it is what admin lists show. */
  readonly prefix: string
  readonly scope: KeyScopeSnapshot
  /** Per-key ceiling. Null means no per-key limit. */
  readonly rateLimitRequests: number | null
  readonly rateLimitWindowSeconds: number | null
  readonly expiresAt: Date | null
  /** Handed out by the console login (`api_keys.via_connect`). Absent: minted like any other. */
  readonly viaConnect?: boolean
}

export interface RouterKeyVerifierDeps {
  /** Unrevoked rows only: a revoked key never reaches the compare, an expired one is told so. */
  readonly loadCandidates: KeyCandidateLoader
  readonly cipher: Pick<CredentialCipher, "decrypt">
  readonly now?: () => Date
  readonly cache?: RouterKeyCacheOptions
  /**
   * Fired once per cache miss that verified. `touchLastUsed` belongs here — it is a write, so it
   * must not be awaited on the request path.
   */
  readonly onVerified?: (key: VerifiedKey) => void
}

export const DEFAULT_KEY_CACHE_MAX_ENTRIES = 4_096
export const DEFAULT_KEY_CACHE_TTL_MS = 60_000
export const DEFAULT_KEY_CACHE_NEGATIVE_TTL_MS = 5_000

export interface RouterKeyVerifier {
  /**
   * @throws KeyRevokedError when the key is unknown, revoked, expired, or malformed.
   * @throws KeyVerificationUnavailableError on bounded-load saturation, repeated invalidation, or a
   *   store failure with no verified copy to serve.
   */
  verify(presented: string): Promise<VerifiedKey>
  /** Drops every cached entry for one key. Called by the admin plane on revoke or edit. */
  invalidate(keyId: string): void
  invalidateAll(): void
}

const UNKNOWN_KEY = "The presented router API key is unknown, revoked, or expired"

/** For whoever presented the exact value: a key that worked yesterday is not an unknown one. */
function expiredKey(expiresAt: Date): string {
  const day = expiresAt.toISOString().slice(0, 10)
  return `This router API key expired on ${day}: log in again, or ask the operator for a new one`
}
const VERIFICATION_BUSY = "Router API key verification is temporarily unavailable; retry shortly"

interface Verified {
  readonly key: VerifiedKey
  readonly loadedAtMs: number
}

export function createRouterKeyVerifier(deps: RouterKeyVerifierDeps): RouterKeyVerifier {
  const now = deps.now ?? (() => new Date())
  const nowMs = () => now().getTime()
  const options = deps.cache ?? {}
  const ttlMs = options.ttlMs ?? DEFAULT_KEY_CACHE_TTL_MS
  const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_KEY_CACHE_NEGATIVE_TTL_MS
  const staleOnErrorMs = options.staleOnErrorMs ?? 0
  const refreshAheadMs = ttlMs * (options.refreshAheadFraction ?? 0.8)
  const maxPending = options.maxPendingLoads ?? 32
  const maxLoadAttempts = options.maxLoadAttempts ?? 3
  const retryAfterSeconds = options.unavailableRetryAfterSeconds ?? 1
  const maxEntries = options.maxEntries ?? DEFAULT_KEY_CACHE_MAX_ENTRIES
  // Kept until the stale-on-error window closes; freshness is judged from `loadedAtMs`.
  const verified = createTtlCache<Verified>({
    maxEntries,
    ttlMs: ttlMs + staleOnErrorMs,
    now: nowMs,
  })
  // Digest -> what its holder is told.
  const refused = createTtlCache<string>({
    maxEntries: options.negativeMaxEntries ?? 1_024,
    ttlMs: negativeTtlMs,
    now: nowMs,
  })
  // keyId -> the digests caching it, so a revocation can find them without scanning.
  const byKeyId = new Map<string, Set<string>>()
  const inFlight = new Map<string, Promise<VerifiedKey>>()
  const pendingLoads = { lookup: 0, recheck: 0 }
  let generation = 0

  const busy = (cause?: unknown) =>
    new KeyVerificationUnavailableError(VERIFICATION_BUSY, {
      retryAfterSeconds,
      ...(cause === undefined ? {} : { cause }),
    })

  const remember = (digest: string, key: VerifiedKey): void => {
    if (byKeyId.size >= maxEntries) {
      for (const [id, digests] of byKeyId) {
        for (const cachedDigest of digests) {
          if (verified.get(cachedDigest) === undefined) digests.delete(cachedDigest)
        }
        if (digests.size === 0) byKeyId.delete(id)
      }
    }
    verified.set(digest, { key, loadedAtMs: nowMs() })
    const digests = byKeyId.get(key.id) ?? new Set<string>()
    digests.add(digest)
    byKeyId.set(key.id, digests)
  }

  const refuse = (digest: string, why: string): KeyRevokedError => {
    verified.delete(digest)
    // Zero means "do not cache a miss at all" — not "cache it already expired", which still evicts.
    if (negativeTtlMs > 0) refused.set(digest, why)
    return new KeyRevokedError(why)
  }

  const match = (candidates: readonly KeyCandidate[], presented: string): KeyCandidate | null => {
    for (const candidate of candidates) {
      let stored: string
      try {
        stored = deps.cipher.decrypt(candidate.row.value)
      } catch {
        // A row this router cannot decrypt (rotated or corrupt envelope) is not a match and is
        // not a reason to fail every other candidate sharing the prefix.
        continue
      }
      if (timingSafeEqualStrings(stored, presented)) return candidate
    }
    return null
  }

  const load = async (digest: string, prefix: string, presented: string) => {
    // An unrelated key edit also advances the fence. Reload within this same coalesced slot
    // instead of calling a valid credential revoked, but bound work under continuous edits.
    for (let attempt = 0; attempt < maxLoadAttempts; attempt++) {
      const startedGeneration = generation
      const found = match(await deps.loadCandidates(prefix), presented)
      if (startedGeneration !== generation) continue
      if (found === null) {
        // An unknown prefix and a mismatching value are deliberately the same answer.
        throw refuse(digest, UNKNOWN_KEY)
      }
      const { row, scope } = found
      const key: VerifiedKey = {
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        scope,
        rateLimitRequests: row.rateLimitRequests,
        rateLimitWindowSeconds: row.rateLimitWindowSeconds,
        expiresAt: row.expiresAt,
        viaConnect: row.viaConnect,
      }
      const over = expiryOf(key, now())
      if (over !== null) throw refuse(digest, expiredKey(over))
      remember(digest, key)
      deps.onVerified?.(key)
      return key
    }
    throw busy()
  }

  /** One coalesced load per digest; `null` when its pending ceiling refuses a new one. */
  const startLoad = (
    kind: keyof typeof pendingLoads,
    digest: string,
    prefix: string,
    presented: string,
  ) => {
    const pending = inFlight.get(digest)
    if (pending !== undefined) return pending
    if (pendingLoads[kind] >= maxPending) return null
    pendingLoads[kind] += 1
    const loading = load(digest, prefix, presented).finally(() => {
      pendingLoads[kind] -= 1
      inFlight.delete(digest)
    })
    inFlight.set(digest, loading)
    return loading
  }

  return {
    async verify(presented) {
      // A malformed value never reaches the database as a query parameter.
      const prefix = routerKeyDisplayPrefix(presented)
      if (prefix === null) throw new KeyRevokedError(UNKNOWN_KEY)

      const digest = createHash("sha256").update(presented, "utf8").digest("base64url")
      const why = refused.get(digest)
      if (why !== undefined) throw new KeyRevokedError(why)

      const cached = verified.get(digest)
      const over = cached === undefined ? null : expiryOf(cached.key, now())
      if (over !== null) throw refuse(digest, expiredKey(over))
      const ageMs = cached === undefined ? Number.POSITIVE_INFINITY : nowMs() - cached.loadedAtMs
      if (cached !== undefined && ageMs < ttlMs) {
        // Refresh ahead: the request is answered now; the reload's outcome lands in the cache.
        if (ageMs >= refreshAheadMs)
          startLoad("recheck", digest, prefix, presented)?.catch(() => undefined)
        return cached.key
      }

      const kind = cached === undefined ? "lookup" : "recheck"
      const loading = startLoad(kind, digest, prefix, presented)
      if (loading === null) {
        // No slot is a store too slow to answer: the copy it could not re-check, on the same bound.
        if (cached !== undefined) return cached.key
        throw busy()
      }
      try {
        return await loading
      } catch (error) {
        if (!isStoreFailure(error)) throw error
        // Bounded by the cache itself: the entry is gone `staleOnErrorMs` past its TTL.
        if (cached !== undefined && verified.get(digest) === cached) return cached.key
        throw busy(error)
      }
    },

    invalidate(keyId) {
      generation += 1
      for (const digest of byKeyId.get(keyId) ?? []) verified.delete(digest)
      byKeyId.delete(keyId)
    },

    invalidateAll() {
      generation += 1
      verified.clear()
      refused.clear()
      byKeyId.clear()
    },
  }
}

/** A failure that says nothing about the key: the store could not answer. */
function isStoreFailure(error: unknown): boolean {
  return !(error instanceof KeyRevokedError || error instanceof KeyVerificationUnavailableError)
}

/** When the key expired, once it has. It is refused like a revoked one, and told why. */
function expiryOf({ expiresAt }: VerifiedKey, at: Date): Date | null {
  return expiresAt !== null && expiresAt.getTime() <= at.getTime() ? expiresAt : null
}
