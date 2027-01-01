import { expect, test } from "bun:test"
import { createKeyAdmission } from "../../../src/composition/key-admission"
import { parseEnv } from "../../../src/config/env"
import {
  createLocalKeyRights,
  createRightsLedger,
} from "../../../src/services/dataplane/key-rate-rights"
import { createMemoryStore } from "../../support/memory-store"

const key = {
  id: "11111111-1111-4111-8111-111111111111",
  updatedAt: new Date(1000),
  rateLimitRequests: 2,
  rateLimitWindowSeconds: 2,
}
const policy = { id: key.id, revision: 1000, limit: 2, windowMs: 2000 }
const config = { maxKeys: 2, maxGrants: 8, leaseMs: 100, batchSize: 1 }

test("fresh settlements do not resurrect expired bucket usage", () => {
  const ledger = createRightsLedger(config)
  const a = ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 0)
  ledger.exchange(
    { ...policy, grant: crypto.randomUUID(), release: true, settle: { grant: a.grant, used: 1 } },
    1,
  )
  const b = ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 2002)
  expect(
    ledger.exchange(
      { ...policy, grant: crypto.randomUUID(), settle: { grant: b.grant, used: 1 } },
      2003,
    ).count,
  ).toBe(1)
})

test("warming more limited keys than cache capacity does not prevent startup", async () => {
  const env = parseEnv({
    DATABASE_URL: "postgres://fixture@127.0.0.1/fixture",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    KEY_CACHE_MAX: "1",
    KEY_RATE_AUTHORITY_URL: "http://127.0.0.1:1",
    KEY_RATE_AUTHORITY_TOKEN: "fixture-authority-token".repeat(2),
  })
  const store = createMemoryStore()
  for (const name of ["first", "second"])
    await store.keys.create({
      name,
      value: "fixture-ciphertext",
      prefix: "fixture",
      rateLimitRequests: 10,
      rateLimitWindowSeconds: 60,
    })
  const admission = createKeyAdmission(env.dataPlane, store.keys, () => new Date(0))
  try {
    await admission.startKeyRights()
  } finally {
    await admission.keyRights?.stop()
  }
})

test("idle empty keys cost no exchange and a sweep yields at its duration budget", async () => {
  let at = 0
  let calls = 0
  const local = createLocalKeyRights({
    maxKeys: 400,
    leaseMs: 2000,
    refreshMs: 100,
    now: () => at,
    exchange: async (request) => {
      calls++
      at += 4
      return { grant: request.grant, count: 0, leaseMs: 2000, retryAfterMs: 2000, exhausted: false }
    },
  })
  for (let i = 0; i < 400; i++) local.track({ ...key, id: crypto.randomUUID() })
  await local.refresh()
  expect(calls).toBeLessThan(270)
  await local.refresh()
  expect(calls).toBe(400)
  await local.refresh()
  expect(calls).toBe(400)
  await local.stop()
})

test("failed warmups back off per key and stop after one lease without traffic", async () => {
  let at = 0
  let recovering = false
  const attempts: number[] = []
  const healthy = { ...key, id: "22222222-2222-4222-8222-222222222222" }
  const local = createLocalKeyRights({
    maxKeys: 2,
    leaseMs: 2000,
    refreshMs: 100,
    now: () => at,
    exchange: async (request) => {
      if (request.id === key.id) {
        attempts.push(at)
        if (!recovering) throw new Error("fixture outage")
      }
      return {
        grant: request.grant,
        count: request.release ? 0 : 1,
        leaseMs: 2000,
        retryAfterMs: 2000,
        exhausted: false,
      }
    },
  })
  local.track(key)
  await local.refresh()
  at = 100
  local.track(healthy)
  await local.refresh()
  expect(local.check(healthy)).toEqual({ allowed: true })
  for (at = 200; at <= 4000; at += 100) await local.refresh()
  expect(attempts).toEqual([0, 200, 600, 1400])

  recovering = true
  expect(() => local.check(key)).toThrow("Shared key admission unavailable")
  expect(attempts).toHaveLength(4)
  await local.refresh()
  expect(attempts).toEqual([0, 200, 600, 1400, 4100])
  expect(local.check(key)).toEqual({ allowed: true })
  await local.stop()
})

test("spaced requests retain unused rights across idle sweeps", async () => {
  let at = 0
  const ledger = createRightsLedger({ ...config, leaseMs: 2000, batchSize: 10 })
  const local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 2000,
    refreshMs: 100,
    now: () => at,
    exchange: async (request) => ledger.exchange(request, at),
  })
  const spaced = { ...key, rateLimitRequests: 10, rateLimitWindowSeconds: 60 }
  local.track(spaced)
  await local.refresh()
  for (at = 100; at <= 10000; at += 100) {
    await local.refresh()
    if (at % 1000 === 0) expect(local.check(spaced)).toEqual({ allowed: true })
  }
  await local.stop()
})

test("settled traffic uses bounded conservative buckets throughout a long window", () => {
  const ledger = createRightsLedger({ ...config, maxGrants: 8 })
  const large = { ...policy, limit: 100000, windowMs: 86400000 }
  let grant = ledger.exchange({ ...large, grant: crypto.randomUUID() }, 0)
  for (let at = 1; at <= 5000; at++) {
    grant = ledger.exchange(
      { ...large, grant: crypto.randomUUID(), settle: { grant: grant.grant, used: 1 } },
      at * 100,
    )
    expect(grant.count).toBe(1)
  }
  expect(
    ledger.exchange(
      {
        ...large,
        limit: 5000,
        revision: 2000,
        grant: crypto.randomUUID(),
        settle: { grant: grant.grant, used: 0 },
      },
      500001,
    ).count,
  ).toBe(0)
})

test("renewal preserves unused rights during a failed exchange", async () => {
  let at = 0
  let fail = false
  const settlements: number[] = []
  let local: ReturnType<typeof createLocalKeyRights>
  local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 100,
    refreshMs: 10,
    now: () => at,
    exchange: async (request) => {
      if (fail) {
        expect(local.check(key)).toEqual({ allowed: true })
        throw new Error("fixture outage")
      }
      if (request.settle) settlements.push(request.settle.used)
      return {
        grant: request.grant,
        count: request.release ? 0 : 10,
        leaseMs: 100,
        retryAfterMs: 100,
        exhausted: false,
      }
    },
  })
  local.track(key)
  await local.refresh()
  at = 90
  fail = true
  await local.refresh()
  expect(local.check(key)).toEqual({ allowed: true })
  fail = false
  await local.stop()
  expect(settlements).toEqual([2])
})

test("a reply arriving during stop is surrendered unused", async () => {
  let finish: (() => void) | undefined
  const settlements: number[] = []
  const local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 100,
    refreshMs: 10,
    now: () => 0,
    exchange: async (request) => {
      if (!request.release)
        await new Promise<void>((resolve) => {
          finish = resolve
        })
      if (request.settle) settlements.push(request.settle.used)
      return {
        grant: request.grant,
        count: request.release ? 0 : 2,
        leaseMs: 100,
        retryAfterMs: 100,
        exhausted: false,
      }
    },
  })
  local.track(key)
  const refreshing = local.refresh()
  const stopping = local.stop()
  finish?.()
  await refreshing
  await stopping
  expect(settlements).toEqual([0])
})

test("unused rights remain consumable while a successful replacement is pending", async () => {
  let at = 0
  let release: (() => void) | undefined
  let delay = false
  const ledger = createRightsLedger({ ...config, batchSize: 4 })
  const warm = { ...key, rateLimitRequests: 10 }
  const local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 100,
    refreshMs: 10,
    now: () => at,
    exchange: async (request) => {
      if (delay && !request.release)
        await new Promise<void>((done) => {
          release = done
        })
      return ledger.exchange(request, at)
    },
  })
  local.track(warm)
  await local.refresh()
  at = 85
  delay = true
  const pending = local.refresh()
  expect(local.check(warm)).toEqual({ allowed: true })
  release?.()
  await pending
  at = 101
  expect(local.check(warm)).toEqual({ allowed: true })
  delay = false
  await local.stop()
})

test("aggregate rights survive transfer, rollback, duplicate settlement and a lost grant", () => {
  const ledger = createRightsLedger(config)
  const a = ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 0)
  const b = ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 0)
  expect(a.count + b.count).toBe(2)
  expect(ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 0).count).toBe(0)
  const transfer = { ...policy, grant: crypto.randomUUID(), settle: { grant: a.grant, used: 0 } }
  const c = ledger.exchange(transfer, 10)
  expect(c.count).toBe(1)
  expect(() => ledger.exchange(transfer, 11)).toThrow()
  const rollback = ledger.exchange(
    {
      ...policy,
      grant: crypto.randomUUID(),
      settle: { grant: c.grant, used: 1 },
    },
    20,
  )
  expect(rollback.count).toBe(0)
  // b's unreported use is held through its last possible use plus the window.
  expect(ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 2099).count).toBe(1)
  expect(ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 2100).count).toBe(1)
})

test("local admission is synchronous and never initiates exchange, even when empty or expired", async () => {
  let at = 0
  let calls = 0
  const ledger = createRightsLedger(config)
  const local = createLocalKeyRights({
    maxKeys: 2,
    leaseMs: 100,
    refreshMs: 10,
    now: () => at,
    exchange: async (request) => {
      calls++
      return ledger.exchange(request, at)
    },
  })
  expect(() => local.check(key)).toThrow("Shared key admission unavailable")
  expect(calls).toBe(0)
  await local.refresh()
  expect(calls).toBe(1)
  expect(local.check(key)).toEqual({ allowed: true })
  expect(() => local.check(key)).toThrow("Shared key admission unavailable")
  expect(calls).toBe(1)
  await local.refresh()
  expect(local.check(key)).toEqual({ allowed: true })
  await local.refresh()
  expect(local.check(key)).toMatchObject({ allowed: false })
  at = 2101
  expect(() => local.check(key)).toThrow("Shared key admission unavailable")
  const before = calls
  await local.stop()
  expect(calls).toBeGreaterThanOrEqual(before)
  expect(() => local.check(key)).toThrow("Shared key admission unavailable")
})

test("lost replies, stale revisions, capacity and late replies never recreate usable rights", async () => {
  const ledger = createRightsLedger({ ...config, batchSize: 2 })
  const id = crypto.randomUUID()
  const grant = ledger.exchange({ ...policy, grant: id }, 0)
  expect(grant.count).toBe(2)
  expect(() => ledger.exchange({ ...policy, grant: id }, 1)).toThrow()
  expect(() =>
    ledger.exchange({ ...policy, revision: 2000, limit: 3, grant: crypto.randomUUID() }, 1),
  ).toThrow()
  expect(() =>
    ledger.exchange({ ...policy, grant: crypto.randomUUID(), settle: { grant: id, used: 3 } }, 1),
  ).toThrow()
  expect(
    ledger.exchange({ ...policy, revision: 2000, limit: 3, grant: crypto.randomUUID() }, 100).count,
  ).toBe(1)
  expect(() => ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 101)).toThrow()
  expect(() =>
    ledger.exchange({ ...policy, revision: 2000, limit: 4, grant: crypto.randomUUID() }, 101),
  ).toThrow()
  let at = 0
  const local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 100,
    refreshMs: 10,
    now: () => at,
    exchange: async (request) => {
      at += 101
      return { grant: request.grant, count: 1, leaseMs: 100, retryAfterMs: 100, exhausted: false }
    },
  })
  local.track(key)
  await local.refresh()
  expect(() => local.check(key)).toThrow("Shared key admission unavailable")
  expect(() => local.track({ ...key, id: crypto.randomUUID() })).toThrow()
  await local.stop()
})

test("empty surrendered grants and inactive local keys release bounded capacity", async () => {
  const ledger = createRightsLedger({ ...config, maxGrants: 3 })
  let grant = ledger.exchange({ ...policy, grant: crypto.randomUUID() }, 0)
  for (let at = 100; at <= 2000; at += 100) {
    grant = ledger.exchange(
      { ...policy, grant: crypto.randomUUID(), settle: { grant: grant.grant, used: 0 } },
      at,
    )
    expect(grant.count).toBe(1)
  }
  let at = 0
  const local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 100,
    refreshMs: 10,
    now: () => at,
    exchange: async (request) => ({
      grant: request.grant,
      count: 0,
      leaseMs: 100,
      retryAfterMs: 100,
      exhausted: false,
    }),
  })
  local.track(key)
  await local.refresh()
  at = 101
  expect(() => local.track({ ...key, id: crypto.randomUUID() })).not.toThrow()
  await local.stop()
})

test("a changed policy fences an outstanding old-policy reply and stale local callers", async () => {
  const settlements: number[] = []
  let resolve:
    | ((reply: {
        grant: string
        count: number
        leaseMs: number
        retryAfterMs: number
        exhausted: boolean
      }) => void)
    | undefined
  let id = ""
  const local = createLocalKeyRights({
    maxKeys: 1,
    leaseMs: 100,
    refreshMs: 10,
    now: () => 0,
    exchange: async (request) => {
      if (request.settle) settlements.push(request.settle.used)
      id = request.grant
      return new Promise((done) => {
        resolve = done
      })
    },
  })
  local.track(key)
  const pending = local.refresh()
  const edited = { ...key, rateLimitRequests: 1, updatedAt: new Date(2000) }
  local.track(edited)
  resolve?.({ grant: id, count: 1, leaseMs: 100, retryAfterMs: 100, exhausted: false })
  await pending
  expect(() => local.check(edited)).toThrow()
  expect(() => local.check(key)).toThrow()
  const stopped = local.stop()
  await Promise.resolve()
  resolve?.({ grant: id, count: 0, leaseMs: 100, retryAfterMs: 100, exhausted: false })
  await stopped
  expect(settlements).toEqual([0])
})
