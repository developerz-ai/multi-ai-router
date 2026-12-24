import { describe, expect, test } from "bun:test"
import { createUsageHistoryRepository } from "@multi-ai-router/db"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "../../../../packages/db/test/integration/usage-history-fixture"
import { createLogger } from "../../src/logging/logger"
import { openRouterKeyRead } from "../../src/providers/drivers/openrouter-key"
import { createKeyDayReader, type KeyDayReader } from "../../src/services/usage-read"
import { account, apiKeyRow, catalog, NOW, newRouterKey } from "../unit/dataplane/fixtures"
import { CRYPTOR, harness, KEY } from "./harness"

/**
 * `billing`, `windows` and `usage` in `GET /v1/providers`, over real HTTP and, for the numbers, the
 * real store: what a key holder's client shows about the subscriptions behind its key. A key reads
 * its own scope and its own numbers, and nothing here can fail the listing.
 */

const KEY_ID = "11111111-1111-4111-8111-111111111111"
const OTHER_KEY = newRouterKey()
const OTHER_ID = "22222222-2222-4222-8222-222222222222"
const GPT_A = "aaaaaaaa-0000-4000-8000-000000000001"
const GPT_B = "aaaaaaaa-0000-4000-8000-000000000002"
const ZAI = "aaaaaaaa-0000-4000-8000-000000000003"

const hours = (count: number) => new Date(NOW.getTime() + count * 3_600_000)

const gpt = (id: string, utilization: number, resetsAt: Date) =>
  account(id, {
    cipher: CRYPTOR,
    apiKey: "sk-gpt",
    provider: "openai-oauth",
    billing: "subscription",
    snapshot: {
      label: `secret label of ${id}`,
      quotaWindows: [
        {
          window: "five_hour",
          utilization,
          utilizationSource: "continuous",
          resetsAt,
          resetSource: "provider-reported",
          lastCheckedAt: NOW,
          advisory: true,
        },
      ],
    },
  })

const ACCOUNTS = [
  gpt(GPT_A, 0.25, hours(3)),
  gpt(GPT_B, 0.5, hours(1)),
  account(ZAI, { cipher: CRYPTOR, apiKey: "sk-zai", provider: "zai" }),
]

interface ProvidersBody {
  readonly object: string
  readonly data: readonly Record<string, unknown>[]
}

function router(
  keyUsage: KeyDayReader | undefined,
  scope: Partial<Parameters<typeof harness>[0]> = {},
) {
  const { app } = harness({
    accounts: ACCOUNTS,
    responses: [],
    otherKeys: [apiKeyRow(OTHER_KEY, CRYPTOR, { id: OTHER_ID, name: "other", scope: "all" })],
    ...(keyUsage === undefined ? {} : { keyUsage }),
    ...scope,
  })
  return async (key = KEY) => {
    const response = await app.request("/v1/providers", {
      headers: { authorization: `Bearer ${key}` },
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    return { text, body: JSON.parse(text) as ProvidersBody }
  }
}

describe("GET /v1/providers, what a client shows about the subscriptions behind its key", () => {
  test("billing and windows per provider, with no account id, label or key id", async () => {
    const list = router(async () => ({ since: new Date(0), byProvider: new Map() }))
    const { body, text } = await list()

    expect(body.data).toEqual([
      {
        id: "openai-oauth",
        accounts: 2,
        available: 2,
        active: 2,
        disabled: 0,
        cooling_down: 0,
        exhausted: 0,
        needs_reauth: 0,
        cooling: [],
        billing: { subscription: 2, metered: 0, free: 0 },
        windows: [
          {
            window: "five_hour",
            accounts: 2,
            used: 0.375,
            resets_at: hours(1).toISOString(),
            limit_usd: null,
            left_usd: null,
          },
        ],
        usage: { since: "1970-01-01T00:00:00.000Z", requests: 0, tokens: 0, cost_usd: 0 },
      },
      expect.objectContaining({
        id: "zai",
        billing: { subscription: 0, metered: 1, free: 0 },
        windows: [],
      }),
    ])
    for (const secret of [GPT_A, GPT_B, ZAI, "secret label", KEY_ID, OTHER_ID])
      expect(text).not.toContain(secret)
  })

  test("a capped OpenRouter key says what is left of it in dollars", async () => {
    const reset = hours(2)
    const read = openRouterKeyRead.read(
      { data: { limit: 30, limit_remaining: 7.5, limit_reset: "daily" } },
      NOW,
    )
    const { body } = await router(undefined, {
      accounts: [
        account(ZAI, {
          cipher: CRYPTOR,
          apiKey: "sk-or",
          provider: "openrouter",
          snapshot: {
            quotaWindows: (read?.quotaWindows ?? []).map((window) => ({
              ...window,
              resetsAt: reset,
            })),
          },
        }),
      ],
    })()

    expect(body.data[0]?.windows).toEqual([
      {
        window: "spend_limit",
        accounts: 1,
        used: 0.75,
        resets_at: reset.toISOString(),
        limit_usd: 30,
        left_usd: 7.5,
      },
    ])
  })

  test("an account outside the key's scope is in none of the numbers", async () => {
    const { body } = await router(undefined, { scope: "accounts", accountIds: [GPT_A] })()

    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({
      id: "openai-oauth",
      billing: { subscription: 1, metered: 0, free: 0 },
      windows: [
        expect.objectContaining({ accounts: 1, used: 0.25, resets_at: hours(3).toISOString() }),
      ],
    })
  })
})

const fixture = usageHistoryFixture()

describe.skipIf(!historyUrl)("GET /v1/providers, the presenting key's own usage of today", () => {
  const TODAY = new Date("2026-01-01T09:00:00.000Z")
  const YESTERDAY = new Date("2025-12-31T23:59:59.000Z")

  const used = (over: Parameters<typeof historyAttempt>[0]) =>
    historyAttempt({ createdAt: TODAY, model: "m", tokensIn: 10, tokensOut: 5, ...over })

  function reader(): KeyDayReader {
    return createKeyDayReader({
      history: createUsageHistoryRepository(fixture.db(), { snapshotStatementTimeoutMs: 5_000 }),
      catalog: catalog(ACCOUNTS),
      now: () => NOW,
      cacheMs: 0,
      timeoutMs: 5_000,
      logger: createLogger({ level: "error", write: () => undefined }),
    })
  }

  test("each key reads its own day, whatever another key did on the same accounts", async () => {
    await fixture.setUnpricedSince("2025-01-01")
    const failedOver = used({ apiKeyId: KEY_ID, accountId: ZAI, outcome: "upstream_error" })
    const attempts = [
      // One request that failed on z.ai and was answered by a subscription.
      failedOver,
      used({
        correlationId: failedOver.correlationId,
        apiKeyId: KEY_ID,
        accountId: GPT_A,
        cacheReadTokens: 100,
        cacheWriteTokens: 1_000,
        costEstimate: "7.000000",
        costBasis: "notional",
      }),
      used({ apiKeyId: KEY_ID, accountId: GPT_B, costEstimate: "1.000000", costBasis: "notional" }),
      used({ apiKeyId: KEY_ID, accountId: ZAI, createdAt: YESTERDAY, tokensIn: 999_999 }),
      used({ apiKeyId: OTHER_ID, accountId: ZAI, tokensIn: 70_000, costEstimate: "3.250000" }),
    ]
    await fixture.usage().insertBatch({
      attempts,
      terminals: attempts
        .slice(1)
        .map((row) => historyTerminal(row, { settledAt: row.createdAt ?? TODAY })),
    })
    const list = router(reader())
    const usage = async (key: string) =>
      Object.fromEntries((await list(key)).body.data.map((row) => [row.id, row.usage]))

    const since = "2026-01-01T00:00:00.000Z"
    expect(await usage(KEY)).toEqual({
      "openai-oauth": { since, requests: 2, tokens: 1_130, cost_usd: 0 },
      // The failed attempt's tokens and spend are this key's; the request ended elsewhere.
      zai: { since, requests: 0, tokens: 15, cost_usd: 0.1 },
    })
    expect(await usage(OTHER_KEY)).toEqual({
      "openai-oauth": { since, requests: 0, tokens: 0, cost_usd: 0 },
      zai: { since, requests: 1, tokens: 70_005, cost_usd: 3.25 },
    })
  })
})

describe("GET /v1/providers when the store cannot answer", () => {
  test("the listing is whole, with usage null", async () => {
    const reader = createKeyDayReader({
      history: { withSnapshot: () => Promise.reject(new Error("connect ECONNREFUSED")) },
      catalog: catalog(ACCOUNTS),
      now: () => NOW,
      cacheMs: 0,
      timeoutMs: 1_000,
      logger: createLogger({ level: "error", write: () => undefined }),
    })
    const { body } = await router(reader)()

    expect(body.data.map((row) => [row.id, row.accounts, row.usage])).toEqual([
      ["openai-oauth", 2, null],
      ["zai", 1, null],
    ])
  })
})
