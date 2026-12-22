import { describe, expect, test } from "bun:test"
import { keyMutationCommitted } from "../../../src/services/admin/coherence"
import { createRateLimiter } from "../../../src/services/dataplane/limits"

describe("committed key mutations", () => {
  function setup() {
    const limiter = createRateLimiter()
    const invalidated: string[] = []
    const key = { id: "key-1", rateLimitRequests: 1, rateLimitWindowSeconds: 60 }
    const hooks = {
      invalidateKey: (id: string) => {
        invalidated.push(id)
      },
      forgetKey: (id: string) => {
        invalidated.push(id)
        limiter.forget(id)
      },
    }
    return { limiter, invalidated, key, hooks }
  }

  test("a rename or scope edit invalidates authorization without granting a new rate window", () => {
    const { limiter, invalidated, key, hooks } = setup()
    expect(limiter.check(key, 0).allowed).toBe(true)
    keyMutationCommitted(hooks, key.id, "update")
    expect(invalidated).toEqual([key.id])
    expect(limiter.check(key, 1).allowed).toBe(false)
    // Changed limits are recognized by the limiter, without resetting unrelated edits.
    expect(limiter.check({ ...key, rateLimitRequests: 2 }, 2).allowed).toBe(true)
  })

  for (const kind of ["revoke", "remove"] as const) {
    test(`${kind} drops authorization and retained rate-limit state`, () => {
      const { limiter, invalidated, key, hooks } = setup()
      limiter.check(key, 0)
      keyMutationCommitted(hooks, key.id, kind)
      expect(invalidated).toEqual([key.id])
      expect(limiter.size).toBe(0)
    })
  }

  test("minting a new key does not invalidate existing state", () => {
    const { invalidated, key, hooks } = setup()
    keyMutationCommitted(hooks, key.id, "create")
    expect(invalidated).toEqual([])
  })
})
