import { describe, expect, test } from "bun:test"
import type { ProviderPreferences } from "@multi-ai-router/core"
import type { PriceCeilingOptions } from "../../src/services/dataplane/price-ceiling"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post } from "./harness"

/**
 * A router key's OpenRouter price ceiling (`OPENROUTER_MAX_PRICE_*`), through the data plane with
 * the real OpenRouter driver and a mocked upstream. Prod 2026-12-10: one dev key spent a $200
 * OpenRouter budget in a day on `anthropic/claude-opus-5.5` ($4/$20 per M). With the ceiling the
 * key's every OpenRouter body carries `provider.max_price`; OpenRouter refuses an over-priced model
 * with a `404`, which harms no account, walks on to a candidate that may serve it, and reaches the
 * client, when nobody does, as a `400` naming the ceiling.
 */

/** The harness's router key (`fixtures.ts`, `apiKeyRow`). */
const HARNESS_KEY_ID = "11111111-1111-4111-8111-111111111111"
const OTHER_KEY_ID = "22222222-2222-4222-8222-222222222222"
const CEILING = { prompt: 1, completion: 5 }
const capping = (keyId: string): PriceCeilingOptions => ({
  keyIds: new Set([keyId]),
  ceiling: CEILING,
})

const OPUS = "anthropic/claude-opus-5.5"
const CHAT = `{"model":"${OPUS}",  "messages":[{"role":"user","content":"fix the bug"}]}`
const STREAMED_CHAT = JSON.stringify({ ...JSON.parse(CHAT), stream: true })
const MESSAGES = JSON.stringify({
  model: OPUS,
  max_tokens: 64,
  messages: [{ role: "user", content: "fix the bug" }],
})

const MAX_PRICE_MESSAGE = "No endpoints found that satisfy the max price for this request"

function maxPriceRefusal(): Response {
  return Response.json(
    {
      error: {
        message: MAX_PRICE_MESSAGE,
        code: 404,
        metadata: { routing_funnel: [], failed_routing_step: "Filter by Max Price" },
      },
    },
    { status: 404 },
  )
}

function chatCompletion(): Response {
  return Response.json({
    id: "chatcmpl_1",
    object: "chat.completion",
    created: 1,
    model: OPUS,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
  })
}

function chatStream(): Response {
  const chunk = {
    id: "chatcmpl_1",
    object: "chat.completion.chunk",
    created: 1,
    model: OPUS,
    choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

function anthropicMessage(): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 7, output_tokens: 1 },
  })
}

const openrouter = (id: string, preferences?: ProviderPreferences) =>
  account(id, {
    provider: "openrouter",
    baseUrl: `https://${id}.openrouter.test/api/v1`,
    cipher: CRYPTOR,
    ...(preferences === undefined ? {} : { providerPreferences: preferences }),
  })

/** A non-OpenRouter account that serves the same model under its own name. */
const vendor = (id: string) =>
  account(id, {
    provider: "anthropic-api",
    baseUrl: `https://${id}.anthropic.test`,
    cipher: CRYPTOR,
    modelAliases: { [OPUS]: "claude-opus-5-5" },
  })

async function sentBody(input: {
  rules: PriceCeilingOptions
  path: "/v1/chat/completions" | "/v1/messages"
  body: string
  preferences?: ProviderPreferences
  reply?: () => Response
}): Promise<string> {
  const { app, upstream } = harness({
    accounts: [openrouter("dev", input.preferences)],
    responses: [input.reply ?? chatCompletion],
    priceCeiling: input.rules,
  })
  const res = await app.request(input.path, post(input.body, bearer()))
  expect(res.status).toBe(200)
  await res.text()
  expect(upstream.calls).toHaveLength(1)
  return upstream.calls[0]?.body ?? ""
}

describe("a capped router key's OpenRouter egress", () => {
  test("a same-dialect body carries the ceiling, the client's bytes otherwise intact", async () => {
    const body = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/chat/completions",
      body: CHAT,
    })
    expect(body).toBe(`{"provider":{"max_price":{"prompt":1,"completion":5}},${CHAT.slice(1)}`)
  })

  test("a streamed same-dialect body carries it too", async () => {
    const body = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/chat/completions",
      body: STREAMED_CHAT,
      reply: chatStream,
    })
    expect(JSON.parse(body).provider).toEqual({ max_price: CEILING })
    expect(JSON.parse(body).stream).toBe(true)
  })

  test("a translated (Anthropic-wire) body carries it", async () => {
    const body = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/messages",
      body: MESSAGES,
    })
    expect(JSON.parse(body).provider).toEqual({ max_price: CEILING })
  })

  test("a client's looser max_price is capped; its tighter one and other fields kept", async () => {
    const client = JSON.stringify({
      ...JSON.parse(CHAT),
      provider: { only: ["anthropic"], max_price: { prompt: 0.5, completion: 20 } },
    })
    const body = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/chat/completions",
      body: client,
    })
    expect(JSON.parse(body).provider).toEqual({
      only: ["anthropic"],
      max_price: { prompt: 0.5, completion: 5 },
    })
  })

  test("a client provider that is not an object does not slip past it", async () => {
    const client = `{"provider":null,${CHAT.slice(1)}`
    const body = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/chat/completions",
      body: client,
    })
    expect(JSON.parse(body).provider).toEqual({ max_price: CEILING })
  })

  test("an unlisted key is sent the client's exact bytes", async () => {
    const body = await sentBody({
      rules: capping(OTHER_KEY_ID),
      path: "/v1/chat/completions",
      body: CHAT,
    })
    expect(body).toBe(CHAT)
  })

  test("stored preferences and the price-sort default compose with it, never replacing it", async () => {
    const priceSort: ProviderPreferences = {
      sort: "price",
      quantizations: ["fp8", "bf16"],
      allow_fallbacks: true,
    }
    const withPriceSort = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/chat/completions",
      body: CHAT,
      preferences: priceSort,
    })
    expect(JSON.parse(withPriceSort).provider).toEqual({ ...priceSort, max_price: CEILING })

    const stored = await sentBody({
      rules: capping(HARNESS_KEY_ID),
      path: "/v1/messages",
      body: MESSAGES,
      preferences: { only: ["deepinfra"] },
    })
    expect(JSON.parse(stored).provider).toEqual({ only: ["deepinfra"], max_price: CEILING })
  })

  test("an account whose surface takes no provider field never gets one", async () => {
    const { app, upstream } = harness({
      accounts: [vendor("vendor")],
      responses: [anthropicMessage],
      priceCeiling: capping(HARNESS_KEY_ID),
    })
    const res = await app.request("/v1/messages", post(MESSAGES, bearer()))
    expect(res.status).toBe(200)
    await res.text()
    expect(upstream.calls[0]?.body).not.toContain('"provider"')
  })
})

describe("OpenRouter refusing the model over the ceiling", () => {
  const POOL = "dev"
  const setup = (accounts: ReturnType<typeof account>[], responses: (() => Response)[]) =>
    harness({
      accounts,
      pools: [
        {
          id: POOL,
          name: POOL,
          policy: "priority-failover",
          kind: "inference",
          members: accounts.map((a, priority) => ({ accountId: a.id, priority })),
        },
      ],
      scope: "pools",
      poolIds: [POOL],
      responses,
      maxAttempts: 8,
      priceCeiling: capping(HARNESS_KEY_ID),
    })

  test("walks on to another vendor that serves the model, and harms no account", async () => {
    const { app, upstream, health, usage } = setup(
      [openrouter("dev-openrouter"), vendor("subscription")],
      [maxPriceRefusal, anthropicMessage],
    )
    const res = await app.request("/v1/messages", post(MESSAGES, bearer()))
    expect(res.status).toBe(200)
    await res.text()

    expect(upstream.calls.map((call) => new URL(call.url).host)).toEqual([
      "dev-openrouter.openrouter.test",
      "subscription.anthropic.test",
    ])
    const state = health.stateOf("dev-openrouter")
    expect(state.breaker.status).toBe("active")
    expect(state.breaker.consecutiveFailures).toBe(0)
    expect(state.refusedModels?.size ?? 0).toBe(0)
    expect(usage.rows.map((row) => [row.accountId, row.httpStatus, row.outcome])).toEqual([
      ["dev-openrouter", 404, "client_error"],
      ["subscription", 200, "success"],
    ])
  })

  test.each([
    ["/v1/chat/completions", CHAT],
    ["/v1/messages", MESSAGES],
  ] as const)(
    "with every candidate refusing, %s answers a 4xx naming the ceiling",
    async (path, body) => {
      const { app, upstream, health } = setup(
        [openrouter("dev-openrouter"), openrouter("shared-openrouter")],
        [maxPriceRefusal, maxPriceRefusal],
      )
      const res = await app.request(path, post(body, bearer()))
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).toContain("price ceiling ($1/M in, $5/M out)")
      expect(text).toContain(OPUS)
      const { error } = JSON.parse(text)
      // The code clients have keyed on since the ceiling shipped, in the dialect that has one.
      if (path === "/v1/chat/completions") expect(error.code).toBe("price_ceiling_exceeded")
      expect(error.type).toBe("invalid_request_error")
      expect(error.router).toMatchObject({
        wall: "request",
        retryable: false,
        signal: "model-unsupported",
      })
      // Both OpenRouter accounts were asked, under the same ceiling, and neither was harmed.
      expect(upstream.calls).toHaveLength(2)
      for (const call of upstream.calls) {
        expect(JSON.parse(call.body).provider.max_price).toEqual(CEILING)
      }
      for (const id of ["dev-openrouter", "shared-openrouter"]) {
        expect(health.stateOf(id).breaker.status).toBe("active")
        expect(health.stateOf(id).breaker.consecutiveFailures).toBe(0)
      }
    },
  )
})

/**
 * The pre-check: OpenRouter's listed prices (`openrouter_price_refresh`, held warm) refuse a capped
 * key's over-priced model before any OpenRouter account is called. Another vendor is still tried.
 */
describe("the listed-price pre-check", () => {
  const POOL = "dev"
  const listed = (prices: Record<string, [number, number]>) => ({
    priceOf: (model: string) => {
      const price = prices[model]
      return price === undefined ? null : { promptPerMtok: price[0], completionPerMtok: price[1] }
    },
  })
  const setup = (
    accounts: ReturnType<typeof account>[],
    responses: (() => Response)[],
    prices: Record<string, [number, number]>,
    keyId = HARNESS_KEY_ID,
  ) =>
    harness({
      accounts,
      pools: [
        {
          id: POOL,
          name: POOL,
          policy: "priority-failover",
          kind: "inference",
          members: accounts.map((a, priority) => ({ accountId: a.id, priority })),
        },
      ],
      scope: "pools",
      poolIds: [POOL],
      responses,
      maxAttempts: 8,
      priceCeiling: capping(keyId),
      openRouterPrices: listed(prices),
    })

  test("an over-priced model skips every OpenRouter account and the subscription serves", async () => {
    const { app, upstream, health } = setup(
      [openrouter("dev-openrouter"), vendor("subscription"), openrouter("shared-openrouter")],
      [anthropicMessage],
      { [OPUS]: [4, 20] },
    )
    const res = await app.request("/v1/messages", post(MESSAGES, bearer()))
    expect(res.status).toBe(200)
    await res.text()
    expect(upstream.calls.map((call) => new URL(call.url).host)).toEqual([
      "subscription.anthropic.test",
    ])
    expect(health.stateOf("dev-openrouter").breaker.status).toBe("active")
  })

  test("with only OpenRouter in scope the client gets the 400 naming the ceiling, no call made", async () => {
    const { app, upstream } = setup(
      [openrouter("dev-openrouter"), openrouter("shared-openrouter")],
      [chatCompletion],
      { [OPUS]: [4, 20] },
    )
    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain("price ceiling ($1/M in, $5/M out)")
    expect(text).toContain("OpenRouter lists it at $4/M in, $20/M out")
    expect(upstream.calls).toHaveLength(0)
  })

  test("a model within the ceiling, or one with no listed price, goes upstream under max_price", async () => {
    const lists: Record<string, [number, number]>[] = [{ [OPUS]: [1, 5] }, {}]
    for (const prices of lists) {
      const { app, upstream } = setup([openrouter("dev-openrouter")], [chatCompletion], prices)
      const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
      expect(res.status).toBe(200)
      await res.text()
      expect(JSON.parse(upstream.calls[0]?.body ?? "{}").provider).toEqual({ max_price: CEILING })
    }
  })

  test("an unlisted key is never pre-checked", async () => {
    const { app, upstream } = setup(
      [openrouter("dev-openrouter")],
      [chatCompletion],
      { [OPUS]: [4, 20] },
      OTHER_KEY_ID,
    )
    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    expect(res.status).toBe(200)
    await res.text()
    expect(upstream.calls[0]?.body).toBe(CHAT)
  })
})
