import { describe, expect, test } from "bun:test"
import type { ProviderPreferences } from "@multi-ai-router/core"
import { withProviderPreferences } from "../../../src/services/dataplane/body/provider-preferences"

/**
 * An OpenRouter account's `provider` preferences, written into the body it is sent. The coding
 * account's case: DeepSeek V4.1 Flash, cheapest endpoint, fp8 or bf16 only — which a model slug's
 * `:floor` suffix could ask for the first half of and never the second.
 */

const CODING: ProviderPreferences = {
  sort: "price",
  quantizations: ["fp8", "bf16"],
  allow_fallbacks: true,
}

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const edit = (text: string, preferences: ProviderPreferences = CODING) =>
  decode(withProviderPreferences(encode(text), preferences))

const CLIENT = `{ "model": "deepseek/deepseek-v4.1-flash",\n  "messages": [{"role":"user","content":"hi"}], "stream": true }`

describe("withProviderPreferences, the merge first", () => {
  test("a body with no provider field gets the account's object, every other byte kept", () => {
    const sent = edit(CLIENT)
    expect(JSON.parse(sent).provider).toEqual(CODING)
    // Spliced, not re-serialized: the client's spacing and key order are still there, verbatim.
    expect(sent).toBe(
      `{"provider":{"sort":"price","quantizations":["fp8","bf16"],"allow_fallbacks":true}, ${CLIENT.slice(2)}`,
    )
  })

  test("a client-sent provider wins field by field; the account fills what it left out", () => {
    const body = JSON.stringify({
      model: "deepseek/deepseek-v4.1-flash",
      provider: { sort: "latency", require_parameters: true },
      messages: [],
    })
    expect(JSON.parse(edit(body)).provider).toEqual({
      sort: "latency",
      quantizations: ["fp8", "bf16"],
      allow_fallbacks: true,
      require_parameters: true,
    })
  })

  test("a client field the account also sets is the client's, including a falsy one", () => {
    const body = JSON.stringify({ provider: { allow_fallbacks: false, quantizations: ["fp16"] } })
    expect(JSON.parse(edit(body)).provider).toEqual({
      sort: "price",
      quantizations: ["fp16"],
      allow_fallbacks: false,
    })
  })

  test("`provider` appearing only inside the conversation is not the client's field", () => {
    const body = JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: '{"provider": "x"}' }],
      tools: [{ type: "function", function: { name: "f", parameters: { provider: {} } } }],
    })
    const sent = JSON.parse(edit(body))
    expect(sent.provider).toEqual(CODING)
    expect(sent.messages).toEqual(JSON.parse(body).messages)
    expect(sent.tools).toEqual(JSON.parse(body).tools)
  })

  test("only the opening of a body that never says provider is read, however long the rest is", () => {
    // Cut off where admission would have refused it: an edit that walked the transcript to its end
    // would find no end and leave the body as it came.
    const cut = '{"model":"m","messages":[{"role":"user","content":"hel'
    expect(edit(cut)).toBe(`{"provider":${JSON.stringify(CODING)},${cut.slice(1)}`)
  })

  test("an empty object body still becomes valid JSON", () => {
    expect(JSON.parse(edit(" {  } "))).toEqual({ provider: CODING })
  })

  test("a client `provider` that is not an object is the client's, and is left for upstream", () => {
    for (const text of ['{"provider":null,"model":"m"}', '{"provider":"deepinfra"}']) {
      expect(edit(text)).toBe(text)
    }
  })

  test("a body that is not a JSON object is returned as the same bytes", () => {
    for (const text of ["[1,2]", "not json", ""]) {
      const bytes = encode(text)
      expect(withProviderPreferences(bytes, CODING)).toBe(bytes)
    }
  })
})

/**
 * A router key's `max_price` ceiling (`OPENROUTER_MAX_PRICE_*`). Unlike every preference above it
 * is a cap: per field the lower of the ceiling and the client's value goes, and a client can never
 * send a body without it. Prod 2026-12-10: one dev spent a $200 OpenRouter budget in a day on
 * `anthropic/claude-opus-5.5` ($4/$20 per M); the deployed ceiling is $1/$5.
 */
describe("withProviderPreferences, the price ceiling", () => {
  const CEILING = { prompt: 1, completion: 5 }
  const OPUS = '{"model":"anthropic/claude-opus-5.5","messages":[]}'
  const capped = (text: string, preferences: ProviderPreferences | null = null) =>
    JSON.parse(decode(withProviderPreferences(encode(text), preferences, CEILING))).provider

  test("a body with no provider gets an object carrying the ceiling, every other byte kept", () => {
    const sent = decode(withProviderPreferences(encode(OPUS), null, CEILING))
    expect(sent).toBe(`{"provider":{"max_price":{"prompt":1,"completion":5}},${OPUS.slice(1)}`)
  })

  test("a client provider without max_price keeps its fields and gains the ceiling", () => {
    const body = JSON.stringify({ model: "m", provider: { sort: "throughput", only: ["a"] } })
    expect(capped(body)).toEqual({ sort: "throughput", only: ["a"], max_price: CEILING })
  })

  test("a client looser than the ceiling is capped, field by field", () => {
    const body = JSON.stringify({ provider: { max_price: { prompt: 4, completion: 20 } } })
    expect(capped(body).max_price).toEqual(CEILING)
  })

  test("a client tighter than the ceiling keeps its own value, and its other fields", () => {
    const body = JSON.stringify({
      provider: { max_price: { prompt: 0.5, completion: 9, request: 0.01, image: 2 } },
    })
    expect(capped(body).max_price).toEqual({ prompt: 0.5, completion: 5, request: 0.01, image: 2 })
  })

  test("a max_price value that is not a finite non-negative number is replaced by the ceiling", () => {
    for (const bad of ['"0.1"', "null", "true", "-1", "[]", "{}", "1e999"]) {
      const body = `{"provider":{"max_price":{"prompt":${bad},"completion":${bad}}}}`
      expect(capped(body).max_price).toEqual(CEILING)
    }
    for (const bad of ['"cheap"', "null", "7", "[1]"]) {
      expect(capped(`{"provider":{"max_price":${bad}}}`).max_price).toEqual(CEILING)
    }
  })

  test("a client provider that is not an object cannot carry the request past the cap", () => {
    for (const bad of ["null", '"deepinfra"', '["a"]', "3"]) {
      expect(capped(`{"provider":${bad},"model":"m"}`)).toEqual({ max_price: CEILING })
    }
    expect(capped('{"provider":null}', CODING)).toEqual({ ...CODING, max_price: CEILING })
  })

  test("a repeated provider key: the one JSON.parse reads is the one capped", () => {
    const body = '{"provider":{},"model":"m","provider":{"max_price":{"prompt":100}}}'
    expect(capped(body).max_price).toEqual(CEILING)
  })

  test("the account's preferences ride beside it and never replace it", () => {
    expect(capped(OPUS, CODING)).toEqual({ ...CODING, max_price: CEILING })
    const client = JSON.stringify({ provider: { sort: "latency", max_price: { prompt: 9 } } })
    expect(capped(client, CODING)).toEqual({ ...CODING, sort: "latency", max_price: CEILING })
  })

  test("a ceiling on one half leaves the other half the client's", () => {
    const body = JSON.stringify({ provider: { max_price: { prompt: 3, completion: 30 } } })
    const sent = JSON.parse(
      decode(withProviderPreferences(encode(body), null, { completion: 5 })),
    ).provider
    expect(sent.max_price).toEqual({ prompt: 3, completion: 5 })
  })

  test("with no ceiling configured the merge is exactly what it was", () => {
    for (const text of ['{"provider":null,"model":"m"}', '{"provider":"deepinfra"}']) {
      expect(decode(withProviderPreferences(encode(text), CODING, null))).toBe(text)
    }
    expect(decode(withProviderPreferences(encode(CLIENT), CODING, null))).toBe(edit(CLIENT))
  })
})
