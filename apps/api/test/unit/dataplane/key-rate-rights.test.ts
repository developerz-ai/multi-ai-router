import { expect, test } from "bun:test"
import {
  createLocalKeyRights,
  createRightsLedger,
} from "../../../src/services/dataplane/key-rate-rights"

const key = {
  id: "11111111-1111-4111-8111-111111111111",
  updatedAt: new Date(1000),
  rateLimitRequests: 2,
  rateLimitWindowSeconds: 2,
}
const policy = { id: key.id, revision: 1000, limit: 2, windowMs: 2000 }
const config = { maxKeys: 2, maxGrants: 8, leaseMs: 100, batchSize: 1 }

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
})
