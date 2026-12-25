import { expect, test } from "bun:test"
import { KeyRevokedError, KeyVerificationUnavailableError } from "@multi-ai-router/core"
import type { ApiKeyRow } from "@multi-ai-router/db"
import { createRouterKeyVerifier, repositoryCandidateLoader } from "../../../src/services/dataplane"
import { apiKeyRow, cipher, NOW, newRouterKey } from "./fixtures"

function deferred() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** One candidate row as the combined statement returns it, scope targets included. */
function loaded(row: ApiKeyRow, poolIds: readonly string[] = []) {
  return { key: row, poolIds, accountIds: [] }
}

for (const invalidateAll of [false, true]) {
  test(`invalidation fences a pending load (all=${invalidateAll})`, async () => {
    const key = newRouterKey()
    const row = apiKeyRow(key, cipher())
    const gate = deferred()
    const entered = deferred()
    let revoked = false
    const verifier = createRouterKeyVerifier({
      loadCandidates: repositoryCandidateLoader({
        findUnrevokedWithTargetsByPrefix: async () => {
          const rows = revoked ? [] : [loaded(row)]
          entered.release()
          await gate.promise
          return rows
        },
      }),
      cipher: cipher(),
      now: () => NOW,
    })
    const result = verifier.verify(key).catch((error: unknown) => error)
    await entered.promise
    revoked = true
    if (invalidateAll) verifier.invalidateAll()
    else verifier.invalidate(row.id)
    gate.release()
    expect(await result).toBeInstanceOf(KeyRevokedError)
    await expect(verifier.verify(key)).rejects.toBeInstanceOf(KeyRevokedError)
  })
}

test("a scope narrowed during a pending load is never served or cached wide", async () => {
  const key = newRouterKey()
  const row = apiKeyRow(key, cipher(), { scope: "pools" })
  const gate = deferred()
  const entered = deferred()
  let targets = ["pool-a", "pool-b"]
  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader({
      findUnrevokedWithTargetsByPrefix: async () => {
        const rows = [loaded(row, targets)]
        entered.release()
        await gate.promise
        return rows
      },
    }),
    cipher: cipher(),
    now: () => NOW,
  })
  const pending = verifier.verify(key)
  await entered.promise
  targets = ["pool-a"]
  verifier.invalidate(row.id)
  gate.release()
  expect((await pending).scope).toEqual({ kind: "pools", poolIds: ["pool-a"] })
  expect((await verifier.verify(key)).scope).toEqual({ kind: "pools", poolIds: ["pool-a"] })
})

test("an unrelated invalidation reloads a pending load once for all waiters", async () => {
  const key = newRouterKey()
  const row = apiKeyRow(key, cipher())
  const gate = deferred()
  const entered = deferred()
  let calls = 0
  let verified = 0
  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader({
      findUnrevokedWithTargetsByPrefix: async () => {
        calls++
        entered.release()
        await gate.promise
        return [loaded(row)]
      },
    }),
    cipher: cipher(),
    now: () => NOW,
    onVerified: () => verified++,
    cache: { maxEntries: 1 },
  })
  const pending = Array.from({ length: 10 }, () => verifier.verify(key))
  await entered.promise
  verifier.invalidate("another-key")
  gate.release()
  const results = await Promise.all(pending)
  expect(results.every((result) => result.id === row.id)).toBe(true)
  expect(calls).toBe(2)
  expect(verified).toBe(1)
  expect((await verifier.verify(key)).id).toBe(row.id)
  expect(calls).toBe(2)
})

test("continuous invalidation during a load is bounded and retryable", async () => {
  const key = newRouterKey()
  const row = apiKeyRow(key, cipher())
  let calls = 0
  let churning = true
  let invalidate = () => {}
  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader({
      findUnrevokedWithTargetsByPrefix: async () => {
        calls++
        if (churning) invalidate()
        return [loaded(row)]
      },
    }),
    cipher: cipher(),
    now: () => NOW,
    cache: { maxEntries: 1 },
  })
  invalidate = () => verifier.invalidate("another-key")
  const results = await Promise.all(
    Array.from({ length: 10 }, () => verifier.verify(key).catch((error: unknown) => error)),
  )
  expect(results.every((result) => result instanceof KeyVerificationUnavailableError)).toBe(true)
  expect(results[0]).toMatchObject({ status: 503, retryAfterSeconds: 1 })
  expect(calls).toBe(3)
  churning = false
  expect((await verifier.verify(key)).id).toBe(row.id)
  expect(calls).toBe(4)
})

test("concurrent identical cache misses share one bounded lookup", async () => {
  const key = newRouterKey()
  const gate = deferred()
  let calls = 0
  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader({
      findUnrevokedWithTargetsByPrefix: async () => {
        calls++
        await gate.promise
        return [loaded(apiKeyRow(key, cipher()))]
      },
    }),
    cipher: cipher(),
    now: () => NOW,
    // The pending ceiling is its own setting (01.1); it used to be the cache size.
    cache: { maxPendingLoads: 1 },
  })
  const pending = Array.from({ length: 10 }, () => verifier.verify(key))
  expect(calls).toBe(1)
  const overloaded = await verifier.verify(newRouterKey()).catch((error: unknown) => error)
  expect(overloaded).toBeInstanceOf(KeyVerificationUnavailableError)
  expect(overloaded).toMatchObject({ status: 503, retryAfterSeconds: 1 })
  expect(calls).toBe(1)
  gate.release()
  expect(await Promise.all(pending)).toHaveLength(10)
})

test("a key expiring during its load is refused", async () => {
  const key = newRouterKey()
  let at = NOW.getTime()
  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader({
      findUnrevokedWithTargetsByPrefix: async () => {
        const row = apiKeyRow(key, cipher(), { expiresAt: new Date(at + 1) })
        at += 2
        return [loaded(row)]
      },
    }),
    cipher: cipher(),
    now: () => new Date(at),
  })
  await expect(verifier.verify(key)).rejects.toBeInstanceOf(KeyRevokedError)
})
