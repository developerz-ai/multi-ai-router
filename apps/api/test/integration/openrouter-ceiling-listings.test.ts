import { describe, expect, test } from "bun:test"
import type { ModelDescriptor } from "@multi-ai-router/core"
import type { OpenRouterPriceList } from "../../src/services/dataplane/billing-rule"
import { createSubscriptionOnlyMatcher } from "../../src/services/dataplane/subscription-only"
import { account, apiKeyRow, jsonResponse, newRouterKey } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness } from "./harness"

/**
 * What a router key under an OpenRouter price ceiling (`OPENROUTER_MAX_PRICE_*`) is listed. Prod
 * 2026-12-25: a key capped at $1/$5 was told by `GET /v1/models/anthropic%2Fclaude-opus-5.6` that it
 * reaches a $4/$20 model, whose every request is a `400` naming the ceiling, and no listing named a
 * single model of the OpenRouter account behind it.
 */

/** The harness's router key (`fixtures.ts`, `apiKeyRow`). */
const HARNESS_KEY_ID = "11111111-1111-4111-8111-111111111111"
const OTHER_KEY_ID = "22222222-2222-4222-8222-222222222222"
/** A key from the console login, which no ceiling below names. */
const HANDED_OUT = newRouterKey()

const DEAR = "anthropic/claude-opus-5.6"
const CHEAP = "deepseek/deepseek-v4.1-flash"
const UNPRICED = "newvendor/unpriced-yet"
/** Listed at no fixed price: OpenRouter picks the model it bills. */
const VARIABLE = "nvidia/switchyard"

const PRICES: OpenRouterPriceList = {
  priceOf: (model) => {
    if (model === DEAR) return { promptPerMtok: 4, completionPerMtok: 20 }
    if (model === CHEAP) return { promptPerMtok: 0.1, completionPerMtok: 0.4 }
    if (model === VARIABLE) return { promptPerMtok: null, completionPerMtok: null }
    return null
  },
}

const row = (id: string): ModelDescriptor => ({
  id,
  contextTokens: 1_000,
  maxOutputTokens: null,
  contextSource: "upstream",
  listingSource: "upstream",
  resolvedModel: null,
})

const openrouter = (supportedModels?: readonly string[]) =>
  account("credit", {
    provider: "openrouter",
    cipher: CRYPTOR,
    ...(supportedModels === undefined ? {} : { snapshot: { supportedModels } }),
  })

/** A subscription-like account that serves the dear model under OpenRouter's name for it. */
const vendor = () =>
  account("vendor", {
    provider: "anthropic-api",
    cipher: CRYPTOR,
    billing: "subscription",
    modelAliases: { [DEAR]: "claude-opus-5-6" },
  })

function router(cappedKey: string, accounts = [openrouter()]) {
  const listed: Record<string, readonly ModelDescriptor[]> = {
    credit: [row(DEAR), row(CHEAP), row(UNPRICED), row(VARIABLE)],
  }
  const { app, upstream } = harness({
    accounts,
    responses: [() => jsonResponse(200, {})],
    models: {
      modelsOf: (id) => listed[id] ?? [],
      describe: (id, model) => listed[id]?.find((entry) => entry.id === model) ?? null,
    },
    priceCeiling: { keyIds: new Set([cappedKey]), ceiling: { prompt: 1, completion: 5 } },
    openRouterPrices: PRICES,
    otherKeys: [apiKeyRow(HANDED_OUT, CRYPTOR, { id: OTHER_KEY_ID, viaConnect: true })],
  })
  const get = async (path: string, key?: string) => {
    const res = await app.request(path, { headers: bearer(key) })
    return { status: res.status, body: await res.json() }
  }
  const ids = async (path: string, key?: string) =>
    ((await get(path, key)).body as { data: { id: string }[] }).data.map((entry) => entry.id)
  return { app, get, ids, upstream }
}

test("a key the console login handed out is under the ceiling without being named by it", async () => {
  const { app, ids, upstream } = router(HARNESS_KEY_ID)
  expect(await ids("/v1/catalog", HANDED_OUT)).toEqual([CHEAP, UNPRICED])
  const refused = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { ...bearer(HANDED_OUT), "content-type": "application/json" },
    body: JSON.stringify({ model: DEAR, messages: [{ role: "user", content: "hi" }] }),
  })
  expect(refused.status).toBe(400)
  expect(JSON.stringify(await refused.json())).toContain("price ceiling")
  expect(upstream.calls).toHaveLength(0)
})

describe("a key under an OpenRouter price ceiling", () => {
  test("/v1/catalog names what the ceiling lets through, and what is not priced yet", async () => {
    expect(await router(HARNESS_KEY_ID).ids("/v1/catalog")).toEqual([CHEAP, UNPRICED])
  })

  test("a key no ceiling names is listed everything", async () => {
    expect(await router(OTHER_KEY_ID).ids("/v1/catalog")).toEqual([DEAR, CHEAP, UNPRICED, VARIABLE])
  })

  test("/v1/models drops a declared model over it", async () => {
    const declared = [openrouter([DEAR, CHEAP])]
    expect(await router(HARNESS_KEY_ID, declared).ids("/v1/models")).toEqual([CHEAP])
    expect(await router(OTHER_KEY_ID, declared).ids("/v1/models")).toEqual([DEAR, CHEAP])
  })

  test("/v1/models/:id is a 404 that names the ceiling, and nothing upstream was asked", async () => {
    const { get, upstream } = router(HARNESS_KEY_ID)
    const answer = await get(`/v1/models/${encodeURIComponent(DEAR)}`)
    expect(answer.status).toBe(404)
    expect(JSON.stringify(answer.body)).toContain("OpenRouter price ceiling ($1/M in, $5/M out)")
    expect((await get(`/v1/models/${encodeURIComponent(CHEAP)}`)).status).toBe(200)
    expect(upstream.calls).toHaveLength(0)
  })

  test("a model another account serves stays, on that account's terms alone", async () => {
    const { get } = router(HARNESS_KEY_ID, [openrouter([DEAR]), vendor()])
    const probed = (await get(`/v1/models/${encodeURIComponent(DEAR)}`)).body as { id: string }
    expect(probed).toMatchObject({
      owned_by: "anthropic-api",
      resolved_model: "claude-opus-5-6",
      billing_classes: ["subscription"],
    })
    const { data } = (await get("/v1/models")).body as { data: { id: string }[] }
    // `created` is the clock's: the probe and the listing are otherwise one answer.
    expect(data).toEqual([probed])
    const catalog = (await get("/v1/catalog")).body as { data: unknown[] }
    expect(catalog.data).toMatchObject([{ id: DEAR, providers: ["anthropic-api"], accounts: 1 }])
  })

  test("a dear model is still named while the account that may serve it only cools down", async () => {
    const cooling = account("vendor", {
      provider: "anthropic-api",
      cipher: CRYPTOR,
      modelAliases: { [DEAR]: "claude-opus-5-6" },
      snapshot: { status: "cooling_down" },
    })
    const { get, ids } = router(HARNESS_KEY_ID, [openrouter(), cooling])
    expect(await ids("/v1/models")).toEqual([DEAR])
    expect((await get(`/v1/models/${encodeURIComponent(DEAR)}`)).body).toMatchObject({
      owned_by: "anthropic-api",
    })
  })
})

test("what only a subscription may serve is listed for the subscription alone", async () => {
  const { app } = harness({
    accounts: [
      openrouter([DEAR, CHEAP]),
      account("sub", {
        provider: "openai-compatible",
        cipher: CRYPTOR,
        billing: "subscription",
        snapshot: { supportedModels: ["anthropic/claude-haiku-5.5"] },
      }),
    ],
    responses: [],
    subscriptionOnly: createSubscriptionOnlyMatcher(["anthropic/*"]),
  })
  const listed = async (path: string) => {
    const res = await app.request(path, { headers: bearer() })
    return ((await res.json()) as { data: { id: string }[] }).data.map((entry) => entry.id)
  }
  expect(await listed("/v1/models")).toEqual(["anthropic/claude-haiku-5.5", CHEAP])
  const absurd = await app.request(`/v1/models/${"a%2F".repeat(3_000)}b`, { headers: bearer() })
  expect(absurd.status).toBe(404)
  const missed = await app.request(`/v1/models/${DEAR}`, { headers: bearer() })
  expect(missed.status).toBe(404)
  expect(await missed.text()).toContain("SUBSCRIPTION_ONLY_MODELS")
})
