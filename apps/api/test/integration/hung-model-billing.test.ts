import { describe, expect, test } from "bun:test"
import { createSubscriptionOnlyMatcher } from "../../src/services/dataplane/subscription-only"
import type { PoolSnapshot } from "../../src/services/routing"
import { account, jsonResponse } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, type HarnessOptions, harness, post } from "./harness"

/**
 * The two reasons to pass an account over for one model, in one pool: it hangs
 * (`routing/hung-model.ts`), and it may not be billed for it (`dataplane/billing-rule.ts`). Either way
 * the next account serves; with none left, the client is told to wait only where waiting helps.
 */

const HUNG = "vendor/hung-model"
const GPT = "openai/gpt-6-luna"
const DEAR = "newvendor/dear-1"
const FRESH = "newvendor/unpriced-1"
const BACKUP = "backup/model"
const SECOND = 1_000

type Options = Parameters<typeof account>[1]

const flat = (id: string, serves: string) =>
  account(id, {
    provider: "openai-compatible",
    baseUrl: `https://${id}.test/v1`,
    cipher: CRYPTOR,
    billing: "subscription",
    modelAliases: { chat: serves },
  })
const openrouter = (serves: string, options: Options = {}) =>
  account("or", {
    provider: "openrouter",
    baseUrl: "https://or.test/api/v1",
    cipher: CRYPTOR,
    modelAliases: { chat: serves },
    ...options,
  })

function setup(
  accounts: NonNullable<HarnessOptions["accounts"]>,
  pool: Partial<PoolSnapshot> = {},
) {
  const h = harness({
    accounts,
    pools: [
      {
        id: "p",
        name: "p",
        policy: "priority-failover",
        kind: "inference",
        members: accounts.map(({ id }, priority) => ({ accountId: id, priority })),
        ...pool,
      },
    ],
    scope: "pools",
    poolIds: ["p"],
    maxAttempts: 8,
    subscriptionOnly: createSubscriptionOnlyMatcher(["openai/*"]),
    priceCeiling: { keyIds: "all", ceiling: { prompt: 1, completion: 5 } },
    openRouterPrices: {
      priceOf: (id) => (id === DEAR ? { promptPerMtok: 3, completionPerMtok: 15 } : null),
    },
    responses: [
      () => {
        const { model } = JSON.parse(h.upstream.calls.at(-1)?.body ?? "{}") as { model: string }
        if (model === FRESH)
          return jsonResponse(404, {
            error: {
              message: "No endpoints found that satisfy the max price for this request",
              code: 404,
              metadata: { failed_routing_step: "Filter by Max Price" },
            },
          })
        if (model !== HUNG)
          return jsonResponse(200, {
            id: "c",
            object: "chat.completion",
            model,
            choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          })
        h.clock.advance(302 * SECOND)
        return jsonResponse(504, { error: { message: "timeout" } })
      },
    ],
  })
  const ask = async (more: object = {}) => {
    const before = h.upstream.calls.length
    const body = { model: "chat", messages: [{ role: "user", content: "hi" }], ...more }
    const res = await h.app.request("/v1/chat/completions", post(JSON.stringify(body), bearer()))
    const text = await res.text()
    return {
      status: res.status,
      retryAfter: res.headers.get("retry-after"),
      text,
      hosts: h.upstream.calls.slice(before).map(({ url }) => new URL(url).host.split(".")[0]),
    }
  }
  return {
    ask,
    /** Three requests whose first account hangs, so that the next one finds it held. */
    hold: async () => {
      for (let i = 0; i < 3; i += 1) await ask()
    },
  }
}

const RULES = [
  ["a model only subscriptions may serve", GPT, "SUBSCRIPTION_ONLY_MODELS"],
  ["a model over the price ceiling", DEAR, "price ceiling"],
] as const

describe.each(RULES)("beside an OpenRouter account refused %s", (_name, model, rule) => {
  test("the next account serves, whichever of the two comes first", async () => {
    const orders = [
      [flat("hangs", HUNG), openrouter(model), flat("last", BACKUP)],
      [openrouter(model), flat("hangs", HUNG), flat("last", BACKUP)],
    ]
    for (const accounts of orders) {
      const router = setup(accounts)
      await router.hold()
      expect(await router.ask()).toMatchObject({ status: 200, hosts: ["last"] })
    }
  })

  test("the pool's member of last resort serves when the two of them empty it", async () => {
    const accounts = [flat("hangs", HUNG), openrouter(model), flat("last", BACKUP)]
    const router = setup(accounts, { overflowAccountId: "last" })
    await router.hold()
    expect(await router.ask()).toMatchObject({ status: 200, hosts: ["last"] })
  })

  test("with nobody left it is a 429 with the hold's end, naming both, and never a bill", async () => {
    const router = setup([flat("hangs", HUNG), openrouter(model)])
    await router.hold()
    const refused = await router.ask()
    expect(refused).toMatchObject({ status: 429, retryAfter: "120", hosts: [] })
    expect(refused.text).toContain("not answering requests for this model (hangs)")
    expect(refused.text).toContain(rule)
  })
})

test("an account both held and refused is a 400: the wait would end in the same refusal", async () => {
  const router = setup([openrouter(HUNG)])
  await router.hold()
  expect((await router.ask()).status).toBe(429)
  const refused = await router.ask({ models: [GPT] })
  expect(refused).toMatchObject({ status: 400, retryAfter: null, hosts: [] })
  expect(refused.text).toContain("SUBSCRIPTION_ONLY_MODELS")
})

test("a price only OpenRouter could refuse walks past the held account too", async () => {
  const router = setup([flat("hangs", HUNG), openrouter(FRESH), flat("last", BACKUP)])
  await router.hold()
  expect(await router.ask()).toMatchObject({ status: 200, hosts: ["or", "last"] })
})
