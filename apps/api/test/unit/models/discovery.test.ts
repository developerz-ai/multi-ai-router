import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import { createModelDiscovery, shippedSubscriptionCatalog } from "../../../src/services/models"
import { accountRow } from "../../support/account-row"
import { modelDiscoveryStore } from "../../support/model-discovery-store"
import { silentLogger } from "../../support/silent-logger"

/**
 * How a model newer than the image gets onto a subscription's listing, and off it again. The
 * upstream is a function here: no request leaves the test. The model ids are made up.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NEW = "claude-sonnet-5-7"
/** A gateway beside the subscriptions, listing the same vendor's models in its own spelling. */
const GATEWAY = { listed: ["anthropic/claude-sonnet-5.6", "anthropic/claude-sonnet-5.7"] }

const sub = (id: string, overrides: Partial<AccountRow> = {}) =>
  accountRow({ id, label: id, provider: "anthropic-oauth", configDir: `/d/${id}`, ...overrides })

type Answer = "ok" | "failed" | "not-sent" | Error

function rig(
  options: {
    readonly accounts?: readonly AccountRow[]
    readonly answer?: (accountId: string, model: string) => Answer
    readonly triesPerDay?: number
    readonly store?: ReturnType<typeof modelDiscoveryStore>
  } = {},
) {
  const store = options.store ?? modelDiscoveryStore()
  const accounts = options.accounts ?? [sub("a")]
  const asked: string[] = []
  let changes = 0
  let at = new Date("2027-01-10T00:00:00.000Z")
  const discover = createModelDiscovery(
    {
      catalog: store.catalog,
      tries: store.tries,
      ask: async (account, model) => {
        const answer = options.answer?.(account.id, model) ?? "ok"
        if (answer === "not-sent") return { tested: false }
        asked.push(`${account.id} ${model}`)
        if (answer instanceof Error) throw answer
        return { tested: true, outcome: answer }
      },
      onChanged: async () => {
        changes += 1
      },
      now: () => at,
    },
    {
      triesPerDay: options.triesPerDay ?? 100,
      triesPerTick: 5,
      retryFirstMs: DAY,
      retryMaxMs: 30 * DAY,
      trafficWindowMs: 3 * HOUR,
    },
  )
  const signal = new AbortController().signal
  return {
    store,
    asked,
    changes: () => changes,
    now: () => at,
    later: (ms: number) => {
      at = new Date(at.getTime() + ms)
    },
    tick: (listings = [GATEWAY]) =>
      discover({ accounts, listings, signal, logger: silentLogger() }),
  }
}

describe("a model a client already used", () => {
  test("is listed for the account that answered, and costs no request", async () => {
    const r = rig({ accounts: [sub("a"), sub("b")] })
    r.store.clientAnswered("a", NEW, r.now())
    await r.tick([])

    expect(r.store.answered("a")).toEqual([NEW])
    expect(r.store.answered("b")).toEqual([])
    expect(r.asked).toEqual([])
    expect(r.changes()).toBe(1)
  })

  test("is listed under its plain name when the client tagged its context window", async () => {
    const r = rig()
    r.store.clientAnswered("a", `${NEW}[1m]`, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([NEW])
  })

  test.each([
    ["an alias", "sonnet"],
    ["a shipped model", "claude-sonnet-5-6"],
    ["another spelling of one", "claude-sonnet-5-6-20261201"],
    ["an older model", "claude-sonnet-4-1"],
    ["another vendor's name", "gpt-9"],
  ])("is not listed when it is %s", async (_why, model) => {
    const r = rig()
    r.store.clientAnswered("a", model, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([])
    expect(r.changes()).toBe(0)
  })

  test("is not listed when the provider refused it afterwards", async () => {
    const r = rig()
    r.store.clientAnswered("a", NEW, new Date(r.now().getTime() - HOUR))
    r.store.clientRefused("a", NEW, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([])
  })
})

describe("a model another listing names", () => {
  test("is asked for once per account, and listed only where it answered", async () => {
    const r = rig({
      accounts: [sub("a"), sub("b")],
      answer: (accountId) => (accountId === "a" ? "ok" : "failed"),
    })
    await r.tick()
    r.later(HOUR)
    await r.tick()

    expect(r.asked.sort()).toEqual([`a ${NEW}`, `b ${NEW}`])
    expect(r.store.answered("a")).toEqual([NEW])
    expect(r.store.answered("b")).toEqual([])
  })

  test("a refusal is asked again after a day, then after twice as long each time", async () => {
    const r = rig({ answer: () => "failed" })
    const askedOn: number[] = []
    for (let day = 0; day <= 70; day += 1) {
      const before = r.asked.length
      await r.tick()
      if (r.asked.length > before) askedOn.push(day)
      r.later(DAY)
    }
    // The wait stops growing at 30 days.
    expect(askedOn).toEqual([0, 1, 3, 7, 15, 31, 61])
    expect(r.store.answered("a")).toEqual([])
  })

  test("an ask that throws counts as sent", async () => {
    const r = rig({ answer: () => new Error("socket") })
    await r.tick()
    await r.tick()
    expect(r.asked).toHaveLength(1)
    expect(r.store.tried("a", NEW)?.tries).toBe(1)
  })

  test("two replicas ask once between them", async () => {
    const store = modelDiscoveryStore()
    const [one, two] = [rig({ store }), rig({ store })]
    await Promise.all([one.tick(), two.tick()])
    expect([...one.asked, ...two.asked]).toEqual([`a ${NEW}`])
    expect(store.answered("a")).toEqual([NEW])
  })

  test("an account that could not be asked keeps its turn, and nothing is counted", async () => {
    let ready = false
    const r = rig({ answer: () => (ready ? "ok" : "not-sent"), triesPerDay: 1 })
    await r.tick()
    expect(r.asked).toEqual([])
    expect(r.store.tried("a", NEW)).toMatchObject({ tries: 0, triedAt: null })

    ready = true
    r.later(HOUR)
    await r.tick()
    expect(r.asked).toEqual([`a ${NEW}`])
  })

  test("a day never spends more than its bound", async () => {
    const accounts = ["a", "b", "c", "d"].map((id) => sub(id))
    const r = rig({ accounts, triesPerDay: 3 })
    for (let hour = 0; hour < 23; hour += 1) {
      await r.tick()
      r.later(HOUR)
    }
    expect(r.asked).toHaveLength(3)
    r.later(2 * HOUR)
    await r.tick()
    expect(r.asked).toHaveLength(4)
  })

  test("with the bound at zero nothing is asked, and a used model is still listed", async () => {
    const r = rig({ triesPerDay: 0 })
    r.store.clientAnswered("a", "claude-opus-6", r.now())
    await r.tick()
    expect(r.asked).toEqual([])
    expect(r.store.answered("a")).toEqual(["claude-opus-6"])
  })

  test("nothing is asked of an account with a listing, an unusable one, or a narrowed one", async () => {
    const r = rig({
      accounts: [
        accountRow({ id: "http", provider: "anthropic-compatible" }),
        sub("off", { status: "disabled" }),
        sub("never-signed-in", { configDir: null }),
        sub("narrowed", { supportedModels: ["claude-opus-5-6"] }),
      ],
    })
    await r.tick()
    expect(r.asked).toEqual([])
  })
})

describe("a model only the vendor's own client names", () => {
  test("is asked for under the name the client resolves its alias to", async () => {
    const r = rig()
    const [row] = shippedSubscriptionCatalog().filter(({ modelId }) => modelId === "sonnet")
    if (row === undefined) throw new Error("no sonnet alias in the shipped table")
    const live = { ...row, listingSource: "live" as const, resolvedModel: `${NEW}[1m]` }
    await r.store.catalog.replaceForAccount("a", [live], r.now(), { keepAnswered: true })
    await r.tick([])

    expect(r.asked).toEqual([`a ${NEW}`])
    expect(r.store.answered("a")).toEqual([NEW])
    // The alias keeps the client's own word.
    expect(r.store.rows().find(({ modelId }) => modelId === "sonnet")).toMatchObject(live)
  })
})

describe("a listed model the provider refuses by name", () => {
  test("leaves the listing, and is asked for again after a day", async () => {
    const r = rig({ answer: () => "ok" })
    await r.tick()
    expect(r.store.answered("a")).toEqual([NEW])

    r.later(HOUR)
    r.store.clientRefused("a", NEW, r.now())
    r.later(HOUR)
    await r.tick()
    expect(r.store.answered("a")).toEqual([])
    expect(r.asked).toHaveLength(1)

    r.later(DAY)
    await r.tick()
    expect(r.asked).toHaveLength(2)
    expect(r.store.answered("a")).toEqual([NEW])
  })

  test("is one model with its tagged name: the newest word on either stands for both", async () => {
    const r = rig()
    r.store.clientAnswered("a", `${NEW}[1m]`, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([NEW])

    // Refused under the tagged name it was learned from.
    r.later(HOUR)
    r.store.clientRefused("a", `${NEW}[1m]`, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([])

    // Answered again, then refused under its plain name: the older tagged answer revives nothing.
    r.later(HOUR)
    r.store.clientAnswered("a", `${NEW}[1m]`, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([NEW])
    r.later(HOUR)
    r.store.clientRefused("a", NEW, r.now())
    await r.tick([])
    expect(r.store.answered("a")).toEqual([])
  })

  test("stays when the refusal is older than its answer", async () => {
    const r = rig()
    r.store.clientRefused("a", NEW, r.now())
    r.later(HOUR)
    await r.tick()
    r.later(HOUR)
    await r.tick()
    expect(r.store.answered("a")).toEqual([NEW])
  })

  test("that vanished without a refusal is asked for again at once", async () => {
    // A replica of the release before replaces the rows and knows nothing of this one.
    const r = rig()
    await r.tick()
    await r.store.catalog.replaceForAccount("a", [], r.now())
    r.later(HOUR)
    await r.tick()
    expect(r.asked).toHaveLength(2)
    expect(r.store.answered("a")).toEqual([NEW])
  })
})
