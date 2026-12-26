import { describe, expect, test } from "bun:test"
import { createSubscriptionOnlyMatcher } from "../../src/services/dataplane/subscription-only"
import {
  createOpenRouterPriceStore,
  parseOpenRouterPrices,
} from "../../src/services/openrouter-prices"
import type { AccountSnapshot } from "../../src/services/routing"
import { SUBSCRIPTION_ONLY_SETTING } from "../support/subscription-only-setting"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, type HarnessOptions, harness, post } from "./harness"

/**
 * The installation's billing rule, attacked: `OPENROUTER_MAX_PRICE_KEYS=*` at $1/$5 and
 * `SUBSCRIPTION_ONLY_MODELS` for GPT and Claude. Each test is one way a dear model, or a cheap GPT or
 * Claude id, could still be billed by the token: 74 of the 140 such ids OpenRouter listed on
 * 2026-12-26 cost at most $2/$10, so no price alone catches them. The account that would bill is
 * passed over, the next one serves, and only with nobody left is the client refused.
 */

const CEILING = { prompt: 1, completion: 5 }
const PATTERNS = SUBSCRIPTION_ONLY_SETTING.split(",")

/** Rows of OpenRouter's own listing (2026-12-26), as its endpoint spells them. */
const listed = (id: string, prompt: string, completion: string, more: object = {}) => ({
  id,
  pricing: { prompt, completion, ...more },
})
const LISTING = {
  data: [
    listed("openai/gpt-6-luna", "0.0000001", "0.0000005"),
    listed("openai/gpt-6-luna:batch", "0.00000005", "0.00000025"),
    listed("~openai/gpt-luna-latest", "0.0000001", "0.0000005"),
    listed("openai/gpt-oss-120b", "0.00000009", "0.00000036"),
    listed("anthropic/claude-haiku-5.5", "0.0000001", "0.0000005"),
    listed("google/gemini-4-carbon", "0.0000015", "0.00001"),
    listed("deepseek/deepseek-v4.1-flash", "0.0000001", "0.0000004"),
    listed("z-ai/glm-5.3:free", "0", "0"),
    listed("openrouter/auto", "-1", "-1"),
    listed("openrouter/free", "0", "0"),
    listed("nvidia/switchyard", "-1", "-1"),
    listed("qwen/qwen3.6-plus", "0.000000325", "0.00000195", {
      overrides: [{ min_prompt_tokens: 256000, prompt: "0.0000013", completion: "0.0000039" }],
    }),
  ],
}

async function prices(listing: unknown = LISTING) {
  const store = createOpenRouterPriceStore({
    load: async () =>
      (parseOpenRouterPrices(listing)?.rows ?? []).map((row) => ({
        ...row,
        fetchedAt: new Date(),
      })),
    refreshIntervalMs: 30_000,
    maxAgeMs: 3_600_000,
  })
  await store.refresh()
  return store
}

const GPT = "openai/gpt-6-luna"
const DEAR = "google/gemini-4-carbon"
const CHEAP = "deepseek/deepseek-v4.1-flash"

const chat = (model: string, more: object = {}) =>
  JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], ...more })

const answer = () =>
  Response.json({
    id: "chatcmpl_1",
    object: "chat.completion",
    created: 1,
    model: "served",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 7, completion_tokens: 1 },
  })

/** OpenRouter's live answer when no endpoint is at or under `max_price` (2026-12-11). */
const overMaxPrice = () =>
  Response.json(
    {
      error: {
        message: "No endpoints found that satisfy the max price for this request",
        code: 404,
        metadata: { failed_routing_step: "Filter by Max Price" },
      },
    },
    { status: 404 },
  )

type Options = Parameters<typeof account>[1]

const openrouter = (id = "or", options: Options = {}) =>
  account(id, {
    provider: "openrouter",
    baseUrl: `https://${id}.openrouter.test/api/v1`,
    cipher: CRYPTOR,
    ...options,
    snapshot: { routingVariants: [":floor", ":nitro", ":exacto", ":online"], ...options?.snapshot },
  })

/** A flat-fee account behind an OpenAI-shaped endpoint, serving any name. */
const subscription = (id = "sub", snapshot: Partial<AccountSnapshot> = {}) =>
  account(id, {
    provider: "openai-compatible",
    baseUrl: `https://${id}.vendor.test/v1`,
    cipher: CRYPTOR,
    billing: "subscription",
    snapshot,
  })

async function ask(
  body: string,
  options: Partial<HarnessOptions> & Pick<HarnessOptions, "accounts">,
  path = "/v1/chat/completions",
) {
  const accounts = options.accounts ?? []
  const { app, upstream } = harness({
    pools: [
      {
        id: "p",
        name: "p",
        policy: "priority-failover",
        kind: "inference",
        members: accounts.map((entry, priority) => ({ accountId: entry.id, priority })),
      },
    ],
    scope: "pools",
    poolIds: ["p"],
    responses: [answer],
    maxAttempts: 8,
    priceCeiling: { keyIds: "all", ceiling: CEILING },
    subscriptionOnly: createSubscriptionOnlyMatcher(PATTERNS),
    openRouterPrices: await prices(),
    ...options,
  })
  const res = await app.request(path, post(body, bearer()))
  return {
    status: res.status,
    headers: res.headers,
    text: await res.text(),
    hosts: upstream.calls.map((call) => new URL(call.url).host.split(".")[0]),
    bodies: upstream.calls.map((call) => JSON.parse(call.body)),
  }
}

/** Nobody was called, and the refusal names the model, the rule and the way out. */
function refused(result: Awaited<ReturnType<typeof ask>>, ...words: string[]) {
  expect(result.hosts).toEqual([])
  expect(result.status).toBe(400)
  for (const word of words) expect(result.text).toContain(word)
}

describe("GPT and Claude, through an account that bills by the token", () => {
  test("a GPT id on an account with no model list is refused, by name, rule and way out", async () => {
    const result = await ask(chat(GPT), { accounts: [openrouter()] })
    refused(result, GPT, "SUBSCRIPTION_ONLY_MODELS", "subscription account")
    // What a client reads instead of the sentence: a model this key cannot reach, never a wait.
    expect(JSON.parse(result.text).error.router).toMatchObject({
      signal: "model-unsupported",
      retryable: false,
      pools: ["p"],
    })
    expect(result.text).toContain(`serves model \\"${GPT}\\"`)
  })

  test("the next account serves it, and the one that bills by the token is never called", async () => {
    const accounts = [openrouter(), subscription(), openrouter("or2")]
    const result = await ask(chat(GPT), { accounts })
    expect(result).toMatchObject({ status: 200, hosts: ["sub"] })
  })

  test("an alias that resolves to one is judged by what goes upstream", async () => {
    const aliased = openrouter("or", { modelAliases: { "gpt-6-luna": GPT, fast: GPT } })
    for (const name of ["gpt-6-luna", "fast"])
      refused(await ask(chat(name), { accounts: [aliased] }), GPT)
    // The same name aliased to a model the rule allows is that model, and is served.
    const allowed = openrouter("or", { modelAliases: { "gpt-6-luna": CHEAP } })
    const served = await ask(chat("gpt-6-luna"), { accounts: [allowed] })
    expect(served.bodies[0]?.model).toBe(CHEAP)
  })

  test.each([
    `${GPT}:batch`,
    `${GPT}:floor`,
    `${GPT}:nitro:exacto`,
    "OpenAI/GPT-6-Luna",
    "~openai/gpt-luna-latest",
    "~Anthropic/claude-haiku-latest:batch",
    "openai/gpt-7-not-listed-yet",
    `${GPT}@preset/cheap`,
  ])("no other spelling of the id gets past it: %s", async (id) => {
    refused(await ask(chat(id), { accounts: [openrouter()] }))
    const declared = openrouter("or", { snapshot: { supportedModels: [id] } })
    refused(await ask(chat(id), { accounts: [declared] }))
  })

  test("the account's own billing label does not open an OpenRouter account", async () => {
    refused(await ask(chat(GPT), { accounts: [openrouter("or", { billing: "subscription" })] }))
  })

  test.each([
    ["kilo", "anthropic/claude-opus-5.6"],
    ["openai-compatible", "azure/gpt-6.2-sol@swedencentral"],
    ["openai-compatible", "claude-opus-5.6"],
  ] as const)("another per-token gateway (%s) is held to it too: %s", async (provider, model) => {
    const gateway = account("gw", {
      provider,
      baseUrl: "https://gw.gateway.test/v1",
      cipher: CRYPTOR,
      snapshot: { supportedModels: [model] },
    })
    refused(await ask(chat(model), { accounts: [gateway] }), "SUBSCRIPTION_ONLY_MODELS")
  })

  test("open weights and embeddings are not what the rule names", async () => {
    const served = await ask(chat("openai/gpt-oss-120b"), { accounts: [openrouter()] })
    expect(served.status).toBe(200)
    const embedded = await ask(
      JSON.stringify({ model: "openai/text-embedding-3-small", input: "hi" }),
      { accounts: [openrouter()] },
      "/v1/embeddings",
    )
    expect(embedded.status).toBe(200)
  })
})

describe("a model above the price", () => {
  test("is refused on every key, naming the ceiling and the listed price", async () => {
    refused(
      await ask(chat(DEAR), { accounts: [openrouter()] }),
      DEAR,
      "price ceiling ($1/M in, $5/M out)",
      "OpenRouter lists it at $1.5/M in, $10/M out",
      "subscription account",
    )
  })

  test.each([`${DEAR}:nitro`, `${DEAR}:floor:online`, "Google/Gemini-4-Carbon"])(
    "a routing variant or another case is the same model at the same price: %s",
    async (id) => {
      refused(await ask(chat(id), { accounts: [openrouter()] }), "price ceiling")
    },
  )

  test("a caller's own higher max_price does not raise it", async () => {
    const generous = { provider: { max_price: { prompt: 100, completion: 500 } } }
    refused(await ask(chat(DEAR, generous), { accounts: [openrouter()] }), "price ceiling")
    const cheap = await ask(chat(CHEAP, generous), { accounts: [openrouter()] })
    expect(cheap.bodies[0]?.provider.max_price).toEqual(CEILING)
  })

  test("nor does one under a key spelled with escapes, which every parser reads as the same key", async () => {
    const body = `{"provi\\u0064er":{"max_price":{"prompt":100,"completion":500}},${chat(CHEAP).slice(1)}`
    const { bodies } = await ask(body, { accounts: [openrouter()] })
    expect(bodies[0]?.provider.max_price).toEqual(CEILING)
  })

  test("a price that rises above it for a long prompt counts as above it", async () => {
    refused(await ask(chat("qwen/qwen3.6-plus"), { accounts: [openrouter()] }), "price ceiling")
  })

  test.each(["openrouter/auto", "nvidia/switchyard"])(
    "a variable price proves nothing and is refused: %s",
    async (id) => {
      refused(await ask(chat(id), { accounts: [openrouter()] }), "no fixed price")
    },
  )

  test("a model an hour old: OpenRouter's live price decides, and the next account serves", async () => {
    const fresh = "newvendor/brand-new-model"
    const alone = await ask(chat(fresh), { accounts: [openrouter()], responses: [overMaxPrice] })
    expect(alone.bodies[0]?.provider.max_price).toEqual(CEILING)
    expect(alone.status).toBe(400)
    expect(alone.text).toContain(fresh)
    expect(alone.text).toContain("price ceiling ($1/M in, $5/M out)")
    expect(JSON.parse(alone.text).error.router.signal).toBe("model-unsupported")

    const pooled = await ask(chat(fresh), {
      accounts: [openrouter(), subscription()],
      responses: [overMaxPrice, answer],
    })
    expect(pooled).toMatchObject({ status: 200, hosts: ["or", "sub"] })

    const cheap = await ask(chat(fresh), { accounts: [openrouter()] })
    expect(cheap.status).toBe(200)
  })
})

describe("the price list not loaded", () => {
  const unloaded = async () => ({ openRouterPrices: await prices({ data: [] }) })

  test("cheap and free models are served, under the ceiling on the wire", async () => {
    for (const id of [CHEAP, "z-ai/glm-5.3:free", "openrouter/free"]) {
      const result = await ask(chat(id), { accounts: [openrouter()], ...(await unloaded()) })
      expect(result.status).toBe(200)
      expect(result.bodies[0]?.provider.max_price).toEqual(CEILING)
    }
  })

  test("a price OpenRouter states in a way nobody can read refuses no model", async () => {
    for (const pricing of [undefined, { input: "0.0000001" }, { prompt: null, completion: null }]) {
      const reshaped = { data: [...LISTING.data.slice(0, 1), { id: CHEAP, pricing }] }
      const result = await ask(chat(CHEAP), {
        accounts: [openrouter()],
        openRouterPrices: await prices(reshaped),
      })
      expect(result.status).toBe(200)
      expect(result.bodies[0]?.provider.max_price).toEqual(CEILING)
    }
  })

  test("GPT, Claude and OpenRouter's own model pickers are refused without it", async () => {
    // `openrouter/fusion` runs its panel without the request's `provider`, so no cap would hold.
    for (const id of [GPT, "anthropic/claude-opus-5.6", "openrouter/auto", "openrouter/fusion"])
      refused(await ask(chat(id), { accounts: [openrouter()], ...(await unloaded()) }))
  })

  test("a dear model of another vendor is OpenRouter's to refuse, by the ceiling it was sent", async () => {
    const result = await ask(chat(DEAR), {
      accounts: [openrouter()],
      responses: [overMaxPrice],
      ...(await unloaded()),
    })
    expect(result.bodies[0]?.provider.max_price).toEqual(CEILING)
    expect(result.status).toBe(400)
    expect(result.text).toContain(DEAR)
  })
})

describe("the account that would bill is the only one left", () => {
  const until = new Date(Date.now() + 60 * 60_000)
  const cooling = subscription("sub", {
    status: "cooling_down",
    health: {
      consecutiveFailures: 1,
      inFlight: 0,
      recentTokens: 0,
      cooldownUntil: until,
      cooldownSource: "provider-reported",
    },
  })

  test("a cooling subscription is a 429 with its reset, never a bill", async () => {
    const result = await ask(chat(GPT), { accounts: [cooling, openrouter()] })
    expect(result.hosts).toEqual([])
    expect(result.status).toBe(429)
    expect(Number(result.headers.get("retry-after"))).toBeGreaterThan(0)
    expect(result.text).toContain("SUBSCRIPTION_ONLY_MODELS")
  })

  test("a subscription that must be reconnected says so, and the rule is named beside it", async () => {
    const parked = subscription("sub", { status: "needs_reauth" })
    const result = await ask(chat(GPT), { accounts: [parked, openrouter()] })
    expect(result.hosts).toEqual([])
    expect(result.status).toBe(503)
    expect(result.text).toContain("sub needs re-auth")
    expect(result.text).toContain("SUBSCRIPTION_ONLY_MODELS")
  })

  test("a subscription out of credits is a 402: the account that serves the model is the reason", async () => {
    const spent = subscription("sub", { status: "exhausted" })
    const result = await ask(chat(GPT), { accounts: [spent, openrouter()] })
    expect(result.hosts).toEqual([])
    expect(result.status).toBe(402)
    expect(result.text).toContain("SUBSCRIPTION_ONLY_MODELS")
  })

  test("an OpenRouter account out of credits is not the reason: a top-up would not serve it", async () => {
    refused(
      await ask(chat(GPT), { accounts: [openrouter("or", { snapshot: { status: "exhausted" } })] }),
    )
  })

  test("a pool's member of last resort is engaged when the rule empties the others", async () => {
    const accounts = [openrouter(), subscription()]
    const result = await ask(chat(GPT), {
      accounts,
      pools: [
        {
          id: "p",
          name: "p",
          policy: "priority-failover",
          kind: "inference",
          members: accounts.map((entry) => ({ accountId: entry.id })),
          overflowAccountId: "sub",
        },
      ],
    })
    expect(result).toMatchObject({ status: 200, hosts: ["sub"] })
  })
})

describe("a body that makes OpenRouter run another model", () => {
  test("its `models` fallbacks are held to the same rule, however the key is spelled", async () => {
    for (const key of ['"models"', '"mod\\u0065ls"'])
      for (const id of [GPT, DEAR, "openrouter/auto"]) {
        const body = `{${key}:${JSON.stringify([CHEAP, id])},${chat(CHEAP).slice(1)}`
        refused(await ask(body, { accounts: [openrouter()] }), id)
      }
    const allowed = chat(CHEAP, { models: ["z-ai/glm-5.3:free"] })
    expect((await ask(allowed, { accounts: [openrouter()] })).status).toBe(200)
  })

  test("so are the models its server tools run, nested ones included", async () => {
    const tool = (type: string, parameters?: object) => ({ type: `openrouter:${type}`, parameters })
    const dear = { model: "~anthropic/claude-opus-latest" }
    const attacks: [unknown[], string][] = [
      [[tool("advisor", dear)], "claude-opus-latest"],
      [[tool("subagent", { tools: [tool("advisor", dear)] })], "claude-opus-latest"],
      // The executor names the model of an advisor that fixes none.
      [[tool("advisor")], "openrouter:advisor"],
      // Neither carries the request's `provider`, so the ceiling would not reach their models.
      [[tool("fusion", { analysis_models: [CHEAP], model: CHEAP })], "openrouter:fusion"],
      [[tool("image_generation", { model: CHEAP })], "openrouter:image_generation"],
    ]
    for (const [tools, word] of attacks)
      refused(await ask(chat(CHEAP, { tools }), { accounts: [openrouter()] }), word)

    const harmless = [
      { type: "function", function: { name: "openrouter:advisor", parameters: {} } },
      tool("web_search"),
      tool("subagent", { name: "worker" }),
      tool("advisor", { model: "openai/gpt-oss-120b" }),
    ]
    const served = await ask(chat(CHEAP, { tools: harmless }), { accounts: [openrouter()] })
    expect(served.status).toBe(200)
  })

  test("a preset is a model and a price the router cannot see", async () => {
    refused(
      await ask(chat(CHEAP, { preset: "@preset/dear" }), { accounts: [openrouter()] }),
      "preset",
    )
    refused(await ask(chat("@preset/dear"), { accounts: [openrouter()] }), "@preset/dear")
  })

  test("names nobody would send: no per-token account is asked, a subscription still serves", async () => {
    for (const models of [["a/".repeat(8_000)], Array.from({ length: 5_000 }, () => CHEAP)]) {
      const body = chat(CHEAP, { models })
      const alone = await ask(body, { accounts: [openrouter(), openrouter("or2")] })
      expect(alone).toMatchObject({ status: 400, hosts: [] })
      expect(alone.text.length).toBeLessThan(2_000)
      expect(await ask(body, { accounts: [openrouter(), subscription()] })).toMatchObject({
        status: 200,
        hosts: ["sub"],
      })
    }
  })

  test("an agent's sixty long tools are served from OpenRouter, a tools array nobody reads is not", async () => {
    const functions = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        type: "function",
        function: {
          name: `t${i}`,
          description: "d".repeat(20_000),
          parameters: { type: "object" },
        },
      }))
    const agent = chat(CHEAP, { tools: functions(60), user: "openrouter:advisor" })
    const served = await ask(agent, { accounts: [openrouter()] })
    expect(served).toMatchObject({ status: 200, hosts: ["or"] })
    expect(served.bodies[0]?.tools).toHaveLength(60)

    const attack = chat(CHEAP, {
      tools: [...functions(200), { type: "openrouter:advisor", parameters: { model: GPT } }],
    })
    expect(await ask(attack, { accounts: [openrouter()] })).toMatchObject({
      status: 400,
      hosts: [],
    })
    expect(await ask(attack, { accounts: [openrouter(), subscription()] })).toMatchObject({
      status: 200,
      hosts: ["sub"],
    })
  })

  test("an account that is not OpenRouter still serves the request", async () => {
    const body = chat(CHEAP, { models: [GPT] })
    const result = await ask(body, { accounts: [openrouter(), subscription()] })
    expect(result).toMatchObject({ status: 200, hosts: ["sub"] })
  })
})

test("neither setting: every model is served and the client's bytes are untouched", async () => {
  for (const id of [GPT, DEAR, "openrouter/auto"]) {
    const { app, upstream } = harness({ accounts: [openrouter()], responses: [answer] })
    const res = await app.request("/v1/chat/completions", post(chat(id), bearer()))
    expect(res.status).toBe(200)
    expect(upstream.calls[0]?.body).toBe(chat(id))
  }
})
