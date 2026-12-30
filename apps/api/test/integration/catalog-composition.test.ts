import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createApp } from "../../src/app"
import { createRuntime, dataPlaneDeps, type Runtime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import { silentLogger } from "../support/silent-logger"

/**
 * `GET /v1/catalog` out of the production composition: what an operator stores and what a provider's
 * listing states, through Postgres, the sweep, the warm stores and `dataPlaneDeps`, which is what
 * `main.ts` mounts. `catalog.test.ts` hands the route its price lookup and so passed on 2.108.3,
 * where the wiring dropped the account and prod answered `pricing: null` for every scoped price.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("catalog_composition", 6)
const MODEL = "deepseek-v4.1-flash-1214"

describe.skipIf(ownDatabaseUrl === "")("the catalog, as the router is composed", () => {
  let runtime: Runtime
  let app: ReturnType<typeof createApp>
  let network: { mockRestore: () => void } | undefined
  const accounts: string[] = []

  beforeAll(async () => {
    // The row as `GET https://api.refuseless.com/v1/models` answered on 2026-12-30, trimmed.
    const listing = async () =>
      Response.json({
        data: [
          {
            id: MODEL,
            context_length: 1_048_576,
            max_output_tokens: 131_072,
            reasoning_efforts: ["off", "low", "medium", "high", "xhigh", "max"],
            reasoning_default: "low",
          },
        ],
      })
    network = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(listing, { preconnect: () => undefined }),
    )
    const database = fixture.get()
    const env = parseEnv({
      DATABASE_URL: fixture.url(),
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      CATALOG_REFRESH_SECONDS: "1",
    })
    const logger = silentLogger()
    runtime = createRuntime({
      env,
      database: database.db,
      sql: database.sql,
      dbPoolStats: database.poolStats,
      logger,
    })
    await runtime.start()
    for (const label of ["priced", "unpriced"]) {
      const created = await runtime.admin.accounts.create({
        label,
        provider: "openai-compatible",
        credential: "sk-test",
        baseUrl: "https://gateway.test/v1",
        supportedModels: [MODEL],
      })
      if (!created.ok) throw new Error(JSON.stringify(created.failure))
      accounts.push(created.value.id)
    }
    const stored = await runtime.admin.settings.update({
      priceOverrides: [
        {
          accountId: accounts[0],
          provider: "openai-compatible",
          model: MODEL,
          inputPerMtok: 0.016,
          outputPerMtok: 0.08,
          cacheReadPerMtok: 0.0022,
          cacheWritePerMtok: 0.016,
        },
      ],
    })
    if (!stored.ok) throw new Error(JSON.stringify(stored.failure))
    await runtime.scheduler.runNow("model_catalog_refresh")
    app = createApp({
      logger,
      admin: runtime.admin,
      probes: {
        database: async () => true,
        accounts: async () => "ok",
        claudeCli: async () => "platform_package",
        shuttingDown: () => false,
      },
      dataPlane: dataPlaneDeps(runtime, env),
    })
  }, 60_000)

  afterAll(async () => {
    await runtime?.stop()
    network?.mockRestore()
  }, 30_000)

  /** The model's row for a key that reaches one account alone. */
  async function row(account: string | undefined) {
    const minted = await runtime.admin.keys.create({
      name: `only-${account}`,
      scope: { kind: "accounts", accountIds: [account ?? ""] },
    })
    if (!minted.ok) throw new Error(JSON.stringify(minted.failure))
    const headers = { authorization: `Bearer ${minted.value.value}` }
    const read = async () => {
      const res = await app.request("/v1/catalog", { headers })
      const body = (await res.json()) as { data: { id: string; context_length: number | null }[] }
      return body.data.find((entry) => entry.id === MODEL)
    }
    // The warm stores pick the sweep's rows up on their own refresh, a second here.
    let found = await read()
    for (let i = 0; i < 100 && found?.context_length == null; i++) {
      await Bun.sleep(50)
      found = await read()
    }
    return found
  }

  test("an account's own price, size and thinking levels are published to a key that reaches it", async () => {
    expect(await row(accounts[0])).toMatchObject({
      context_length: 1_048_576,
      max_output_tokens: 131_072,
      reasoning: {
        supported: true,
        toggle: true,
        effort: ["low", "medium", "high", "xhigh", "max"],
        default: "low",
      },
      pricing: { currency: "USD", input_per_mtok: 0.016, output_per_mtok: 0.08 },
    })
  })

  test("a key that reaches only the other account sees no price from it", async () => {
    expect(await row(accounts[1])).toMatchObject({ context_length: 1_048_576, pricing: null })
  })
})
