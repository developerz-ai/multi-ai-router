import { describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createRuntime, type Runtime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import { createLogger } from "../../src/logging/logger"
import type { LeaseGrant } from "../../src/services/leases"
import { cipher } from "../unit/dataplane/fixtures"
import { plainKey, vendHarness } from "./key-vending-harness"

/**
 * What an operator's edit does to a vend account's leases, cooldown and watchers: a verdict on the
 * old key never outlives it. The edits go through the production composition root, so its wiring is
 * under test; the apps' calls go through real Hono on the same runtime's vend plane.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("key_vending_rekey", 6)

function harness() {
  const logs: string[] = []
  const database = fixture.get()
  const runtime: Runtime = createRuntime({
    env: parseEnv({
      DATABASE_URL: fixture.url(),
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    }),
    database: database.db,
    sql: database.sql,
    dbPoolStats: database.poolStats,
    logger: createLogger({ level: "warn", write: (line) => logs.push(line) }),
  })
  const apps = vendHarness(fixture.get, { plane: runtime.vend })
  return {
    ...apps,
    runtime,
    alerts: () => logs.filter((line) => line.includes("vend account state changed")),
    statusOf: async (id: string) => (await apps.accounts.findById(id))?.status,
    /** One pool, one account on `old`, and one router key per app. */
    async pooled(name: string, appNames: readonly string[]) {
      const pool = await apps.pools.create({ name })
      const account = await apps.vendAccount([pool.id], `${name}-1`, plainKey(), false)
      const keys: string[] = []
      for (const app of appNames)
        keys.push(await apps.routerKey(`${name}-${app}`, "pools", [pool.id]))
      return { pool, account, keys }
    },
  }
}

describe.skipIf(ownDatabaseUrl === "")("key vending: an operator edits the account", () => {
  for (const reported of ["invalid", "exhausted"] as const) {
    test(`a late "${reported}" on the old key's lease is 410 and leaves the new key ready`, async () => {
      const h = harness()
      const { pool, account, keys } = await h.pooled(`rekey-${reported}`, ["a", "b"])
      const [appA = "", appB = ""] = keys
      const first = await h.issue(appA, { pool: pool.id })
      const second = await h.issue(appB, { pool: pool.id })
      await h.call("POST", `/v1/leases/${first.leaseId}/report`, appA, { state: reported })

      const fresh = plainKey()
      const edited = await h.runtime.admin.accounts.update(account.id, { credential: fresh })
      expect(edited.ok && edited.value.status).toBe("active")

      const late = await h.call("POST", `/v1/leases/${second.leaseId}/report`, appB, {
        state: reported,
      })
      expect(late.status).toBe(410)
      expect(await late.json()).toMatchObject({ error: { code: "lease_expired" } })
      expect(await h.statusOf(account.id)).toBe("active")
      expect((await h.call("POST", `/v1/leases/${second.leaseId}/renew`, appB, {})).status).toBe(
        410,
      )
      const again = await h.read<LeaseGrant>(
        await h.call("POST", "/v1/leases", appB, { pool: pool.id }),
      )
      expect(again.credential).toBe(fresh)
    })
  }

  test("the old key's rate-limit cooldown goes with it, and watchers hear the new key", async () => {
    const h = harness()
    const { pool, account, keys } = await h.pooled("rekey-cooling", ["a"])
    const [app = ""] = keys
    const lease = await h.issue(app, { pool: pool.id })
    await h.call("POST", `/v1/leases/${lease.leaseId}/report`, app, {
      state: "rate_limited",
      retryAfterSeconds: 604_800,
    })
    expect((await h.call("POST", "/v1/leases", app, { pool: pool.id })).status).toBe(429)
    const heard: string[] = []
    h.runtime.vend.events.subscribe(pool.id, (event) => heard.push(event.event))

    await h.runtime.admin.accounts.update(account.id, { credential: plainKey() })

    expect(heard).toEqual(["account.ready"])
    expect((await h.call("POST", "/v1/leases", app, { pool: pool.id })).status).toBe(201)
  })

  test("Re-check now frees a cooling vend account and announces it", async () => {
    const h = harness()
    const { pool, account, keys } = await h.pooled("recheck-cooling", ["a"])
    const [app = ""] = keys
    const lease = await h.issue(app, { pool: pool.id })
    await h.call("POST", `/v1/leases/${lease.leaseId}/report`, app, {
      state: "rate_limited",
      retryAfterSeconds: 604_800,
    })
    const heard: string[] = []
    h.runtime.vend.events.subscribe(pool.id, (event) => heard.push(event.event))

    const rechecked = await h.runtime.admin.recheck.recheck(account.id)

    expect(rechecked.ok && rechecked.value.rechecked).toBe(true)
    expect(rechecked.ok && rechecked.value.clearedStatus).toBeUndefined()
    expect(heard).toEqual(["account.ready"])
    expect((await h.call("POST", "/v1/leases", app, { pool: pool.id })).status).toBe(201)
  })

  test("re-keying a parked account and re-enabling one both announce account.ready", async () => {
    const h = harness()
    const { pool, account, keys } = await h.pooled("edit-events", ["a"])
    const [app = ""] = keys
    const heard: string[] = []
    h.runtime.vend.events.subscribe(pool.id, (event) => heard.push(event.event))
    const lease = await h.issue(app, { pool: pool.id })
    await h.call("POST", `/v1/leases/${lease.leaseId}/report`, app, { state: "exhausted" })
    await h.runtime.admin.accounts.update(account.id, { credential: plainKey() })
    expect(heard).toEqual(["account.exhausted", "account.ready"])

    await h.runtime.admin.accounts.disable(account.id)
    // A new key for an account the operator holds disabled readies nothing.
    await h.runtime.admin.accounts.update(account.id, { credential: plainKey() })
    await h.runtime.admin.accounts.update(account.id, { label: "edit-events-renamed" })
    expect(heard).toHaveLength(2)

    await h.runtime.admin.accounts.update(account.id, { status: "active" })
    expect(heard).toEqual(["account.exhausted", "account.ready", "account.ready"])
    expect(h.alerts()).toHaveLength(3)
    expect(h.alerts().at(-1)).toContain('"cause":"operator"')
  })

  test("a rate limit reported on a key replaced meanwhile does not cool the new one", async () => {
    const h = vendHarness(fixture.get)
    const pool = await h.pools.create({ name: "rekey-cool-race" })
    const account = await h.vendAccount([pool.id], "rekey-cool-race-1", plainKey())
    const key = await h.routerKey("rekey-cool-race", "pools", [pool.id])
    const lease = await h.issue(key, { pool: pool.id })
    const heard: string[] = []
    h.vend.events.subscribe(pool.id, (event) => heard.push(event.event))
    const read = h.leaseRepository.findLeasedAccount
    // The row as it was read; the operator's edit is over before the app's report acts on it.
    h.leaseRepository.findLeasedAccount = async (id, routerKeyId) => {
      const before = await read(id, routerKeyId)
      await h.accounts.updateOperatorAccount({
        id: account.id,
        patch: { authMaterial: cipher().encrypt(plainKey()) },
        unpark: true,
        now: new Date(),
      })
      await h.vend.operatorEdited(account.id)
      return before
    }

    const late = await h.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
      state: "rate_limited",
      retryAfterSeconds: 604_800,
    })

    expect(late.status).toBe(410)
    expect(heard).toEqual(["account.ready"])
    expect((await h.call("POST", "/v1/leases", key, { pool: pool.id })).status).toBe(201)
  })

  for (const seen of ["old", "new"] as const) {
    test(`a report on the old key that reads the ${seen} one late leaves the new key's cooldown alone and says nothing`, async () => {
      const h = vendHarness(fixture.get)
      const pool = await h.pools.create({ name: `rekey-both-cool-${seen}` })
      const account = await h.vendAccount([pool.id], `rekey-both-cool-${seen}-1`, plainKey())
      const key = await h.routerKey(`rekey-both-cool-${seen}`, "pools", [pool.id])
      const report = (leaseId: string, retryAfterSeconds: number) =>
        h.call("POST", `/v1/leases/${leaseId}/report`, key, {
          state: "rate_limited",
          retryAfterSeconds,
        })
      const lease = await h.issue(key, { pool: pool.id })
      const heard: string[] = []
      h.vend.events.subscribe(pool.id, ({ event, data }) => {
        const minutes = (Date.parse(data.resetAt ?? data.at) - Date.now()) / 60_000
        heard.push(`${event} ${Math.round(minutes)}`)
      })
      const read = h.accounts.findById
      // While the old key's report waits for the row, the key is replaced and the new one is limited.
      h.accounts.findById = async (id) => {
        h.accounts.findById = read
        const before = await read(id)
        await h.accounts.updateOperatorAccount({
          id: account.id,
          patch: { authMaterial: cipher().encrypt(plainKey()) },
          unpark: true,
          now: new Date(),
        })
        await h.vend.operatorEdited(account.id)
        const fresh = await h.issue(key, { pool: pool.id })
        expect((await report(fresh.leaseId, 600)).status).toBe(200)
        return seen === "old" ? before : read(id)
      }

      expect((await report(lease.leaseId, 604_800)).status).toBe(410)
      expect(heard).toEqual(["account.ready 0", "account.cooling_down 10"])

      const refused = await h.call("POST", "/v1/leases", key, { pool: pool.id })
      expect(refused.status).toBe(429)
      expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(600)
      await h.vend.operatorRecheck(account.id)
      expect((await h.call("POST", "/v1/leases", key, { pool: pool.id })).status).toBe(201)
    })
  }

  test("a verdict on the old key that is answered after the re-key is not announced over it", async () => {
    const h = vendHarness(fixture.get)
    const pool = await h.pools.create({ name: "rekey-late-reply" })
    const account = await h.vendAccount([pool.id], "rekey-late-reply-1", plainKey())
    const key = await h.routerKey("rekey-late-reply", "pools", [pool.id])
    const lease = await h.issue(key, { pool: pool.id })
    const heard: string[] = []
    h.vend.events.subscribe(pool.id, ({ event }) => heard.push(event))
    const park = h.vendAccounts.park
    h.vendAccounts.park = async (input) => {
      const parked = await park(input)
      await h.accounts.updateOperatorAccount({
        id: account.id,
        patch: { authMaterial: cipher().encrypt(plainKey()) },
        unpark: true,
        now: new Date(),
      })
      await h.vend.operatorEdited(account.id)
      return parked
    }

    const late = await h.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
      state: "exhausted",
    })

    expect(late.status).toBe(410)
    expect(heard).toEqual(["account.ready"])
  })

  test("the new key's report counts before the edit that stored it is announced", async () => {
    const h = vendHarness(fixture.get)
    const pool = await h.pools.create({ name: "rekey-window" })
    const account = await h.vendAccount([pool.id], "rekey-window-1", plainKey())
    const key = await h.routerKey("rekey-window", "pools", [pool.id])
    const limited = async () => {
      const { leaseId } = await h.issue(key, { pool: pool.id })
      return h.call("POST", `/v1/leases/${leaseId}/report`, key, { state: "rate_limited" })
    }
    expect((await limited()).status).toBe(200)
    const heard: string[] = []
    h.vend.events.subscribe(pool.id, ({ event }) => heard.push(event))

    await h.accounts.updateOperatorAccount({
      id: account.id,
      patch: { authMaterial: cipher().encrypt(plainKey()) },
      unpark: true,
      now: new Date(),
    })
    expect((await limited()).status).toBe(200)
    await h.vend.operatorEdited(account.id)

    expect(heard).toEqual(["account.cooling_down"])
    expect((await h.call("POST", "/v1/leases", key, { pool: pool.id })).status).toBe(429)
  })

  test("an enable overtaken by a report does not announce ready after it", async () => {
    const h = vendHarness(fixture.get)
    const pool = await h.pools.create({ name: "recheck-overtaken" })
    const account = await h.vendAccount([pool.id], "recheck-overtaken-1", plainKey())
    const key = await h.routerKey("recheck-overtaken", "pools", [pool.id])
    const lease = await h.issue(key, { pool: pool.id })
    const heard: string[] = []
    h.vend.events.subscribe(pool.id, ({ event }) => heard.push(event))
    const pools = h.pools.findByIds
    // The enable is looking up whom to tell when the app's report comes in and is told.
    h.pools.findByIds = async (ids) => {
      h.pools.findByIds = pools
      const reported = await h.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
        state: "rate_limited",
      })
      expect(reported.status).toBe(200)
      return pools(ids)
    }

    await h.vend.operatorEdited(account.id)

    expect(heard).toEqual(["account.cooling_down"])
  })

  test("a re-key landing between a report's read and its write wins", async () => {
    const h = vendHarness(fixture.get)
    const pool = await h.pools.create({ name: "rekey-race" })
    const account = await h.vendAccount([pool.id], "rekey-race-1", plainKey())
    const key = await h.routerKey("rekey-race", "pools", [pool.id])
    const lease = await h.issue(key, { pool: pool.id })
    const park = h.vendAccounts.park
    h.vendAccounts.park = async (input) => {
      await h.accounts.updateOperatorAccount({
        id: account.id,
        patch: { authMaterial: cipher().encrypt(plainKey()) },
        unpark: true,
        now: new Date(),
      })
      return park(input)
    }

    const late = await h.call("POST", `/v1/leases/${lease.leaseId}/report`, key, {
      state: "invalid",
    })

    expect(late.status).toBe(410)
    expect((await h.accounts.findById(account.id))?.status).toBe("active")
  })
})
