import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { createOpenRouterModelPriceRepository } from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createApp } from "../../src/app"
import { createRuntime, type Runtime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import { silentLogger } from "../support/silent-logger"
import { SUBSCRIPTION_ONLY_SETTING } from "../support/subscription-only-setting"

/**
 * The billing rule through the production composition root: two settings and a price list in
 * Postgres, against every seam that spends or offers. `billing-rule.test.ts` attacks the rule itself;
 * a wire dropped between the two typechecks, because without a rule everything is allowed.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("billing_rule", 6)

const CHEAP = "tencent/hy4-flash"
/** The release after it, which OpenRouter lists beside it. */
const CHEAPER = "tencent/hy4.1-flash"
const DEAR = "newvendor/dear-1"
/** Picks another model for each request, and says so with OpenRouter's `-1`. */
const PICKER = "nvidia/switchyard"
/** A row as an older release left it: no price, and no word on why. */
const UNREAD = "newvendor/cheap-1"
const VENDOR = "openai/gpt-6-luna"

const logger = silentLogger()

function composed(overrides: Record<string, string> = {}): Runtime {
  const database = fixture.get()
  return createRuntime({
    env: parseEnv({
      DATABASE_URL: fixture.url(),
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      SUBSCRIPTION_ONLY_MODELS: SUBSCRIPTION_ONLY_SETTING,
      OPENROUTER_MAX_PRICE_KEYS: "*",
      OPENROUTER_MAX_PRICE_PROMPT: "1",
      OPENROUTER_MAX_PRICE_COMPLETION: "5",
      ACCOUNT_TEST_NOW_COOLDOWN_SECONDS: "0",
      ...overrides,
    }),
    database: database.db,
    sql: database.sql,
    dbPoolStats: database.poolStats,
    logger,
  })
}

describe.skipIf(ownDatabaseUrl === "")("the billing rule, as the router is composed", () => {
  const sent: { url: string; body: unknown }[] = []
  let runtime: Runtime
  let app: ReturnType<typeof createApp>
  let account = ""
  let key = ""
  let network: { mockRestore: () => void } | undefined

  beforeAll(async () => {
    const upstream = async (input: Request | URL | string, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init)
      const text = await request.text()
      // The scheduler reads the listings on its own clock: a read of one is no answer to a request.
      const listing = new URL(request.url).pathname.endsWith("/models")
      if (!listing) sent.push({ url: request.url, body: JSON.parse(text) })
      if (listing)
        return Response.json({
          data: ["newvendor/dear-0", CHEAP, CHEAPER, DEAR, VENDOR].map((id, at) => ({
            id,
            created: 1_790_000_000 + at,
          })),
        })
      return Response.json({
        id: "c",
        object: "chat.completion",
        created: 1,
        model: CHEAP,
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    network = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(upstream, { preconnect: () => undefined }),
    )
    const database = fixture.get()
    await createOpenRouterModelPriceRepository(database.db).replaceAll(
      [
        { modelId: CHEAP, promptPerMtok: 0.1, completionPerMtok: 0.4 },
        { modelId: CHEAPER, promptPerMtok: 0.1, completionPerMtok: 0.3 },
        { modelId: DEAR, promptPerMtok: 3, completionPerMtok: 15 },
        { modelId: PICKER, promptPerMtok: -1, completionPerMtok: -1 },
        { modelId: VENDOR, promptPerMtok: 0.2, completionPerMtok: 1 },
      ],
      new Date(),
    )
    await database.sql`insert into openrouter_model_prices (model_id, fetched_at) values (${UNREAD}, now())`
    runtime = composed()
    await runtime.start()
    const created = await runtime.admin.accounts.create({
      label: "list-free",
      provider: "openrouter",
      credential: "sk-or-v1-test",
    })
    const minted = await runtime.admin.keys.create({ name: "any-key" })
    if (!created.ok || !minted.ok) throw new Error("could not seed the router")
    account = created.value.id
    key = minted.value.value
    app = createApp({
      logger,
      admin: runtime.admin,
      probes: {
        database: async () => true,
        accounts: async () => "ok",
        claudeCli: async () => "platform_package",
        shuttingDown: () => false,
      },
      dataPlane: {
        verifier: runtime.verifier,
        dispatcher: runtime.dispatcher,
        catalog: runtime.catalog,
        health: runtime.health,
        models: runtime.models,
        prices: (provider, model) => runtime.prices.lookup(provider, model),
        billingRule: runtime.billingRule,
        keyUsage: runtime.keyUsage,
        serverIdleTimeoutSeconds: 60,
      },
    })
  }, 60_000)

  afterAll(async () => {
    await runtime?.stop()
    network?.mockRestore()
  }, 30_000)

  const headers = () => ({ authorization: `Bearer ${key}`, "content-type": "application/json" })
  const ask = async (model: string) => {
    sent.length = 0
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    })
    return { status: res.status, text: await res.text(), sent: [...sent] }
  }

  test("a request for a refused model never leaves, on a key no setting names", async () => {
    for (const [model, rule] of [
      [VENDOR, "SUBSCRIPTION_ONLY_MODELS"],
      [DEAR, "price ceiling ($1/M in, $5/M out)"],
      [PICKER, "no fixed price"],
    ] as const) {
      const answer = await ask(model)
      expect(answer.status).toBe(400)
      expect(answer.text).toContain(rule)
      expect(answer.sent).toEqual([])
    }
  })

  test("any other model is served, under the ceiling on the wire", async () => {
    for (const model of [CHEAP, UNREAD, "newvendor/listed-a-minute-ago", "openai/gpt-oss-120b"]) {
      const answer = await ask(model)
      expect(answer.status).toBe(200)
      expect(answer.sent[0]?.body).toMatchObject({
        model,
        provider: { max_price: { prompt: 1, completion: 5 } },
      })
    }
  })

  test("no listing offers a refused model", async () => {
    for (const model of [VENDOR, DEAR])
      expect((await app.request(`/v1/models/${model}`, { headers: headers() })).status).toBe(404)
    expect((await app.request(`/v1/models/${CHEAP}`, { headers: headers() })).status).toBe(200)
  })

  test("the gauge an alert reads counts no account that would be refused", async () => {
    const pool = await runtime.admin.pools.create({
      name: "gauged",
      members: [{ accountId: account }],
    })
    if (!pool.ok) throw new Error(JSON.stringify(pool.failure))
    // The inventory names pools by id, so it is set after one exists: a second runtime reads it.
    const gauged = composed({
      METRIC_POOL_MODEL_INVENTORY: JSON.stringify({ [pool.value.id]: [CHEAP, DEAR, VENDOR] }),
    })
    await gauged.start()
    try {
      const available = (model: string) =>
        gauged.metrics
          .expose()
          .split("\n")
          .find((line) =>
            line.startsWith(
              `router_pool_model_available_accounts{pool_id="${pool.value.id}",model="${model}",admission="ordinary"}`,
            ),
          )
          ?.split(" ")
          .at(-1)
      // The router does not wait for the price list at boot.
      for (let i = 0; i < 100 && available(DEAR) !== "0"; i++) await Bun.sleep(20)
      expect(available(CHEAP)).toBe("1")
      expect(available(VENDOR)).toBe("0")
      expect(available(DEAR)).toBe("0")
    } finally {
      await gauged.stop()
    }
  })

  test("Test now does not ask for one, and Discover does not add one", async () => {
    sent.length = 0
    const tested = await runtime.admin.testNow.test(account, { model: VENDOR })
    if (!tested.ok) throw new Error(JSON.stringify(tested.failure))
    expect(tested.value.message).toContain("SUBSCRIPTION_ONLY_MODELS")
    expect(sent).toEqual([])

    // What it does ask for goes under the ceiling: nobody here knows this one's price.
    await runtime.admin.testNow.test(account, { model: "newvendor/listed-a-minute-ago" })
    expect(sent.map((call) => call.body)).toMatchObject([
      { provider: { max_price: { prompt: 1, completion: 5 } } },
    ])

    const found = await runtime.admin.discoverModels.discover(account)
    if (!found.ok) throw new Error(JSON.stringify(found.failure))
    expect(found.value.models).toEqual([CHEAP, CHEAPER])
  })

  test("the hourly sweep adds the newer release it may be billed for, and no other", async () => {
    const created = await runtime.admin.accounts.create({
      label: "listed",
      provider: "openrouter",
      credential: "sk-or-v1-test",
      supportedModels: [CHEAP, "newvendor/dear-0"],
    })
    if (!created.ok) throw new Error(JSON.stringify(created.failure))
    await runtime.scheduler.runNow("model_catalog_refresh")
    const swept = await runtime.admin.accounts.get(created.value.id)
    if (!swept.ok) throw new Error(JSON.stringify(swept.failure))
    expect(swept.value.supportedModels).toEqual([CHEAP, "newvendor/dear-0", CHEAPER])
  })
})
