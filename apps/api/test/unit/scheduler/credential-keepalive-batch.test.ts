import { describe, expect, test } from "bun:test"
import { createLogger } from "../../../src/logging/logger"
import { createCredentialKeepaliveTask } from "../../../src/scheduler/tasks/credential-keepalive"
import { IDLE_PROBE_MODELS } from "../../../src/scheduler/tasks/idle-account-probe"
import { accountRow } from "../../support/account-row"

/**
 * Who gets a place in the keepalive's batch, and when it stops handing them out. The batch bounds
 * turns that ran: an account whose turn is declined gives its place to the next one due.
 */

const NOW = new Date("2026-12-28T12:00:00.000Z")
const MIN = 60_000
const HOUR = 60 * MIN

interface HarnessOptions {
  /** Access-token expiry per account id, relative to NOW. */
  readonly expiresIn: Readonly<Record<string, number>>
  /** Accounts whose turn background admission declines at the last moment: a spent weekly window. */
  readonly declined?: readonly string[]
  /** Runs inside each account's lookup, and inside the admission read after it. */
  readonly lookup?: (id: string) => Promise<void>
  readonly admission?: (id: string) => Promise<void>
}

function harness(options: HarnessOptions) {
  const rows = Object.keys(options.expiresIn).map((id) =>
    accountRow({ id, provider: "anthropic-oauth", status: "active" }),
  )
  const row = (id: string) => rows.find((account) => account.id === id)
  const expiry = new Map(
    Object.entries(options.expiresIn).map(([id, ms]) => [id, NOW.getTime() + ms]),
  )
  const tested: string[] = []
  const lines: Record<string, unknown>[] = []
  const task = createCredentialKeepaliveTask({
    accounts: {
      listSummaries: async () => rows,
      findById: async (id) => {
        await options.lookup?.(id)
        return row(id)
      },
      readEligibleBackgroundAccount: async (id) => {
        await options.admission?.(id)
        return row(id)
      },
    },
    readMetadata: async ({ id }) => ({
      accessTokenExpiresAt: new Date(expiry.get(id) ?? 0),
      refreshTokenExpiresAt: null,
      subscriptionType: "max",
      rateLimitTier: null,
      hasTokens: true,
    }),
    test: async (id) => {
      tested.push(id)
      if (options.declined?.includes(id) === true) return { tested: false }
      expiry.set(id, NOW.getTime() + 8 * HOUR)
      return { tested: true, outcome: "ok" }
    },
    models: IDLE_PROBE_MODELS,
    policy: { leadMs: 5 * MIN, retryMs: 60 * MIN },
    batchSize: 5,
    intervalMs: 3 * MIN,
  })
  const run = (signal: AbortSignal = new AbortController().signal) =>
    task.run({
      now: NOW,
      logger: createLogger({ level: "debug", write: (line) => lines.push(JSON.parse(line)) }),
      signal,
    })
  return {
    run,
    tested,
    tick: () => lines.find((line) => line.msg === "credential keepalive"),
  }
}
/** Everything that can go on without the lookup or admission a test holds back has gone on. */
const settled = () => Bun.sleep(0)

describe("a place in the batch", () => {
  /** Prod 2026-12-28: five spent accounts, always the oldest, kept a serving one out for days. */
  test("is not used by accounts whose turn is always declined", async () => {
    const spent = ["s1", "s2", "s3", "s4", "s5"]
    const h = harness({
      expiresIn: { ...Object.fromEntries(spent.map((id) => [id, -HOUR])), healthy: 4 * MIN },
      declined: spent,
    })
    const outcome = await h.run()

    expect(h.tested).toContain("healthy")
    expect(outcome).toEqual({ outcome: "success", itemsProcessed: 1 })
    expect(h.tick()).toMatchObject({
      outcome: "success",
      due: 6,
      deferred: 0,
      refreshed: 1,
      probed: 1,
      skipped: 5,
    })
  })

  test("is used by a turn that ran, and only what nobody looked at is deferred", async () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i"]
    const h = harness({
      expiresIn: Object.fromEntries(ids.map((id, i) => [id, (i - 9) * MIN])),
      declined: ["a", "c"],
    })
    const outcome = await h.run()

    expect([...h.tested].sort()).toEqual(["a", "b", "c", "d", "e", "f", "g"])
    expect(outcome).toEqual({ outcome: "partial", itemsProcessed: 5 })
    expect(h.tick()).toMatchObject({ due: 9, deferred: 2, probed: 5, skipped: 2 })
  })
})

describe("a tick that has to stop", () => {
  test("takes nobody else after an error, and reports it once every turn has ended", async () => {
    const ids = ["broken", "b", "c", "d", "e", "f", "g", "h"]
    const others = Promise.withResolvers<void>()
    const h = harness({
      expiresIn: Object.fromEntries(ids.map((id, i) => [id, (i - 9) * MIN])),
      declined: ["c", "d", "e", "f", "g", "h"],
      lookup: async (id) => {
        if (id === "broken") throw new Error("lookup failed")
        await others.promise
      },
    })
    let ended = false
    const running = h.run().finally(() => {
      ended = true
    })
    await settled()
    expect(ended).toBe(false)

    others.resolve()
    const outcome = await running
    expect(outcome).toMatchObject({ outcome: "failed", itemsProcessed: 1 })
    expect(outcome.error).toContain("lookup failed")
    expect([...h.tested].sort()).toEqual(["b", "c", "d", "e"])
    await settled()
    expect(h.tested).toHaveLength(4)
  })

  test("defers what is left when it is stopped before it starts", async () => {
    const h = harness({ expiresIn: { due: MIN } })
    expect((await h.run(AbortSignal.abort())).outcome).toBe("partial")
    expect(h.tested).toEqual([])
    expect(h.tick()).toMatchObject({ due: 1, deferred: 1 })
  })

  for (const step of ["lookup", "admission"] as const)
    test(`starts no turn when it is stopped during the ${step}`, async () => {
      const stopping = new AbortController()
      const held = Promise.withResolvers<void>()
      const h = harness({ expiresIn: { due: MIN }, [step]: () => held.promise })
      const running = h.run(stopping.signal)
      await settled()
      stopping.abort()
      held.resolve()

      expect((await running).outcome).toBe("partial")
      expect(h.tested).toEqual([])
    })
})
