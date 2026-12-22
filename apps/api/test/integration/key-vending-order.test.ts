import { describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { cipher } from "../unit/dataplane/fixtures"
import { plainKey, vendHarness } from "./key-vending-harness"

/**
 * Two operations on one vend account at the same time. Each hook below starts the second one while
 * the first is between its statement and its event, which is where they used to change places: apps
 * must hear the two in the order they took effect, and the last event must match the account.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("key_vending_order", 6)

/** Lets `work` go as far as it can without waiting for it: it may be queued behind the caller. */
const overlap = (work: Promise<unknown>) => Promise.race([work, Bun.sleep(150)])

async function scene(name: string, now?: () => Date) {
  const h = vendHarness(fixture.get, now === undefined ? {} : { now })
  const pool = await h.pools.create({ name })
  const account = await h.vendAccount([pool.id], `${name}-1`, plainKey())
  const key = await h.routerKey(name, "pools", [pool.id])
  const first = await h.issue(key, { pool: pool.id })
  // A report of a spent or refused key ends its own lease, so a second one needs its own.
  const second = await h.issue(key, { pool: pool.id })
  const heard: string[] = []
  h.vend.events.subscribe(pool.id, ({ event }) => heard.push(event))
  return {
    h,
    pool,
    account,
    heard,
    second,
    report: (state: string, retryAfterSeconds?: number, { leaseId } = first) =>
      h.call("POST", `/v1/leases/${leaseId}/report`, key, {
        state,
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      }),
    release: ({ leaseId } = first) => h.call("POST", `/v1/leases/${leaseId}/release`, key),
    lease: () => h.call("POST", "/v1/leases", key, { pool: pool.id }),
    leased: () => h.issue(key, { pool: pool.id }),
    /** The operator's edit as the accounts service runs it: the commit, then what follows it. */
    edit: (
      patch: { authMaterial?: string; status?: "active" | "disabled" },
      afterCommit: () => Promise<unknown> = async () => undefined,
    ) =>
      h.vend.transitions.operatorEdit(account.id, async () => {
        await h.accounts.updateOperatorAccount({
          id: account.id,
          patch,
          unpark: patch.authMaterial !== undefined,
          now: now?.() ?? new Date(),
        })
        await afterCommit()
      }),
  }
}

const newKey = () => ({ authMaterial: cipher().encrypt(plainKey()) })

describe.skipIf(ownDatabaseUrl === "")("key vending: one account, one operation at a time", () => {
  test("Re-check now during an exhausted report is heard after it", async () => {
    const { h, account, heard, report, lease } = await scene("order-recheck")
    const park = h.vendAccounts.park
    let recheck: Promise<boolean> | undefined
    h.vendAccounts.park = async (input) => {
      const parked = await park(input)
      recheck = h.vend.transitions.operatorRecheck(account.id)
      await overlap(recheck)
      return parked
    }

    expect((await report("exhausted")).status).toBe(200)
    expect(await recheck).toBe(true)

    expect(heard).toEqual(["account.exhausted", "account.ready"])
    expect((await lease()).status).toBe(201)
  })

  test("a rate limit reported during a refill still cools the account", async () => {
    const { h, account, heard, second, report, lease } = await scene("order-refill")
    await report("exhausted")
    const row = await h.accounts.findById(account.id)
    if (row === undefined) throw new Error("the account is gone")
    const move = h.accounts.updateStatusWhen
    let limited: Promise<Response> | undefined
    h.accounts.updateStatusWhen = async (...input) => {
      const moved = await move(...input)
      limited = Promise.resolve(report("rate_limited", 600, second))
      await overlap(limited)
      return moved
    }

    expect(await h.vend.vendRefill.markReady(row, "refill")).toBe(true)
    expect((await limited)?.status).toBe(200)

    expect(heard).toEqual(["account.exhausted", "account.ready", "account.cooling_down"])
    expect((await lease()).status).toBe(429)
  })

  test("Re-check now on a cooldown that is due, its timer still to run, announces ready once", async () => {
    let clock = Date.now()
    const { h, account, heard, report } = await scene("order-due", () => new Date(clock))
    await report("rate_limited", 60)
    clock += 61_000

    await h.vend.transitions.operatorRecheck(account.id)
    await h.vend.transitions.operatorRecheck(account.id)

    expect(heard).toEqual(["account.cooling_down", "account.ready"])
  })

  test("enabling an account whose cooldown is due, its timer still to run, announces ready once", async () => {
    let clock = Date.now()
    const { h, account, heard, report, edit } = await scene("order-due-on", () => new Date(clock))
    await report("rate_limited", 60)
    await edit({ status: "disabled" })
    clock += 61_000

    await edit({ status: "active" })
    await h.vend.transitions.operatorRecheck(account.id)

    expect(heard).toEqual(["account.cooling_down", "account.ready"])
  })

  test("an account moved to another pool while it is refilled is ready in the pool it is in", async () => {
    const { h, pool, account, heard, report } = await scene("order-move")
    const other = await h.pools.create({ name: "order-move-to" })
    const elsewhere: string[] = []
    h.vend.events.subscribe(other.id, ({ event }) => elsewhere.push(event))
    await report("exhausted")
    const move = h.accounts.updateStatusWhen
    h.accounts.updateStatusWhen = async (...input) => {
      await h.pools.replaceMembers(pool.id, [])
      await h.pools.replaceMembers(other.id, [{ accountId: account.id }])
      return move(...input)
    }

    expect(await h.vend.transitions.operatorRecheck(account.id)).toBe(true)

    expect(heard).toEqual(["account.exhausted"])
    expect(elsewhere).toEqual(["account.ready"])
  })

  test("a re-key during a report on the old key waits for it, and has the last word", async () => {
    for (const state of ["exhausted", "rate_limited"] as const) {
      const { h, heard, report, lease, edit } = await scene(`order-rekey-${state}`)
      let edited: Promise<void> | undefined
      const start = async <T>(answer: T): Promise<T> => {
        edited ??= edit(newKey())
        await overlap(edited)
        return answer
      }
      const { park } = h.vendAccounts
      h.vendAccounts.park = async (input) => start(await park(input))
      const { findByIds } = h.pools
      h.pools.findByIds = async (ids) => start(await findByIds(ids))

      expect((await report(state, state === "rate_limited" ? 604_800 : undefined)).status).toBe(200)
      await edited

      const said = state === "exhausted" ? "account.exhausted" : "account.cooling_down"
      expect(heard).toEqual([said, "account.ready"])
      expect((await lease()).status).toBe(201)
    }
  })

  for (const state of ["exhausted", "invalid", "rate_limited"] as const) {
    test(`a "${state}" on the old key, read before a re-key that is not over, moves nothing`, async () => {
      const { h, account, heard, report, lease, edit } = await scene(`order-late-${state}`)
      const committed = Promise.withResolvers<void>()
      const followUp = Promise.withResolvers<void>()
      const read = h.leaseRepository.findForKey
      let edited: Promise<void> | undefined
      h.leaseRepository.findForKey = async (...input) => {
        const before = await read(...input)
        edited = edit(newKey(), () => {
          committed.resolve()
          return followUp.promise
        })
        await committed.promise
        return before
      }

      const late = Promise.resolve(report(state, state === "rate_limited" ? 604_800 : undefined))
      await committed.promise
      await overlap(late)
      expect(heard).toEqual([])
      followUp.resolve()
      await edited

      expect((await late).status).toBe(410)
      expect(heard).toEqual(["account.ready"])
      expect((await h.accounts.findById(account.id))?.status).toBe("active")
      expect((await lease()).status).toBe(201)
    })
  }

  for (const state of ["exhausted", "rate_limited"] as const) {
    test(`a "${state}" on a lease that is released before its turn moves nothing`, async () => {
      const { h, account, heard, report, release, lease } = await scene(`order-release-${state}`)
      const read = h.leaseRepository.findForKey
      let released: Response | undefined
      h.leaseRepository.findForKey = async (...input) => {
        h.leaseRepository.findForKey = read
        const before = await read(...input)
        released = await release()
        return before
      }

      expect((await report(state)).status).toBe(410)

      expect(released?.status).toBe(204)
      expect(heard).toEqual([])
      expect((await h.accounts.findById(account.id))?.status).toBe("active")
      expect((await lease()).status).toBe(201)
    })
  }

  test("a release during a report waits for it, and the report stays on the lease", async () => {
    const { h, pool, second, report, release } = await scene("order-release-after")
    const writes: string[] = []
    const { findForKey, release: end, report: record } = h.leaseRepository
    h.leaseRepository.release = (...input) => {
      writes.push("release")
      return end(...input)
    }
    h.leaseRepository.report = (...input) => {
      writes.push("report")
      return record(...input)
    }
    const { park } = h.vendAccounts
    let released: Promise<Response> | undefined
    h.vendAccounts.park = async (input) => {
      const parked = await park(input)
      const read = Promise.withResolvers<void>()
      h.leaseRepository.findForKey = async (...lease) => {
        const found = await findForKey(...lease)
        read.resolve()
        return found
      }
      released = Promise.resolve(release(second))
      // Its one read is done, so nothing but the turn is left between the release and its write.
      await read.promise
      await Bun.sleep(0)
      writes.push("parked")
      return parked
    }

    expect((await report("exhausted", undefined, second)).status).toBe(200)
    expect((await released)?.status).toBe(204)

    expect(writes).toEqual(["parked", "report", "release"])
    const rows = await h.leaseRepository.listForPool(pool.id, 10)
    expect(rows.find((row) => row.id === second.leaseId)?.reportedState).toBe("exhausted")
  })

  test("a rate limit that waited longer than it lasts still cools the account", async () => {
    let clock = Date.now()
    const { h, pool, report, lease, edit } = await scene("order-short", () => new Date(clock))
    const resets: (string | undefined)[] = []
    h.vend.events.subscribe(pool.id, ({ data }) => resets.push(data.resetAt))
    const { findForKey } = h.leaseRepository
    const read = Promise.withResolvers<void>()
    h.leaseRepository.findForKey = async (...input) => {
      const found = await findForKey(...input)
      read.resolve()
      return found
    }
    let limited: Promise<Response> | undefined

    await edit({}, async () => {
      limited = Promise.resolve(report("rate_limited", 1))
      await read.promise
      clock += 2_000
    })

    expect((await limited)?.status).toBe(200)
    expect(resets).toEqual([new Date(clock + 1_000).toISOString()])
    expect((await lease()).status).toBe(429)
  })

  test("a report is finished even when nobody can be told", async () => {
    const { h, pool, account, second, heard, report } = await scene("order-untold")
    h.pools.listMembershipsForAccount = () => Promise.reject(new Error("connection lost"))

    expect((await report("exhausted", undefined, second)).status).toBe(200)

    expect(heard).toEqual([])
    expect((await h.accounts.findById(account.id))?.status).toBe("exhausted")
    const rows = await h.leaseRepository.listForPool(pool.id, 10)
    expect(rows.find((row) => row.id === second.leaseId)?.releasedAt).not.toBeNull()
  })

  test("a new key is leased from its commit on, whatever cooldown the old one had", async () => {
    const { heard, report, lease, leased, edit } = await scene("order-new-key")
    await report("rate_limited", 604_800)
    expect((await lease()).status).toBe(429)
    let limited: Promise<Response> | undefined

    await edit(newKey(), async () => {
      limited = Promise.resolve(report("rate_limited", 600, await leased()))
      await overlap(limited)
    })

    expect((await limited)?.status).toBe(200)
    expect(heard).toEqual(["account.cooling_down", "account.ready", "account.cooling_down"])
    const refused = await lease()
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(600)
  })

  test("a report during an enable's announcement is heard after it", async () => {
    const { h, heard, report, edit } = await scene("order-enable")
    await edit({ status: "disabled" })
    const { findByIds } = h.pools
    let limited: Promise<Response> | undefined
    h.pools.findByIds = async (ids) => {
      h.pools.findByIds = findByIds
      const pools = await findByIds(ids)
      limited = Promise.resolve(report("rate_limited", 600))
      await overlap(limited)
      return pools
    }

    await edit({ status: "active" })

    expect((await limited)?.status).toBe(200)
    expect(heard).toEqual(["account.ready", "account.cooling_down"])
  })

  test("an edit that fails after its commit is still announced, and blocks nothing", async () => {
    const { heard, report, lease, leased, edit } = await scene("order-failed-edit")
    await report("rate_limited", 604_800)

    const failed = edit(newKey(), () => Promise.reject(new Error("audit row not written")))
    await expect(failed).rejects.toThrow("audit row not written")

    expect(heard).toEqual(["account.cooling_down", "account.ready"])
    expect((await report("exhausted", undefined, await leased())).status).toBe(200)
    expect((await lease()).status).not.toBe(201)
  })

  test("a re-key committed by another process still beats a report's write", async () => {
    // The order is one process's own; the write names the key too.
    const { h, account, report } = await scene("order-other-process")
    const { park } = h.vendAccounts
    h.vendAccounts.park = async (input) => {
      await h.accounts.updateOperatorAccount({
        id: account.id,
        patch: newKey(),
        unpark: true,
        now: new Date(),
      })
      return park(input)
    }

    expect((await report("invalid")).status).toBe(410)
    expect((await h.accounts.findById(account.id))?.status).toBe("active")
  })
})
