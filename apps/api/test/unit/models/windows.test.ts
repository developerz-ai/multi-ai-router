import { describe, expect, test } from "bun:test"
import { ProviderId } from "@multi-ai-router/core"
import { lookupContextWindow } from "../../../src/services/models"

describe("shipped context window lookup", () => {
  for (const model of ["constructor", "toString", "__proto__", "constructor-2026-01-01"]) {
    test(`${model} cannot inherit a context row or a family row`, () => {
      for (const provider of ProviderId.options) {
        expect(lookupContextWindow(provider, model)).toBeNull()
      }
    })
  }
})

/**
 * The ChatGPT/Codex subscription backend is not the OpenAI API: `gpt-5.5` takes 272,000 there and
 * is published at 1,050,000 on the API. Its sizes are its own listing's, live, so no shipped row
 * may answer for it — least of all the API's.
 */
describe("a ChatGPT subscription has no shipped window", () => {
  test.each(["gpt-6.3-astra", "gpt-5.5", "gpt-4.1"])("%s", (model) => {
    expect(lookupContextWindow("openai-oauth", model)).toBeNull()
  })
})

/**
 * `contextTokens` is published as `max_input_tokens`, so where OpenAI states a maximum input beside
 * the total window, the input figure is the one a client may plan by: a prompt sized to the total
 * is refused 128,000 tokens early (developers.openai.com/api/docs/models/<id>, read 2026-12-14).
 */
describe("the OpenAI API's shipped windows are its stated maximum input", () => {
  test.each([
    ["gpt-6.3-astra", 922_000, 128_000],
    ["gpt-6.2-sol", 922_000, 128_000],
    ["gpt-6-luna", 922_000, 128_000],
    ["gpt-5.6-terra", 922_000, 128_000],
    ["gpt-5.4-mini", 272_000, 128_000],
    ["gpt-5.3-codex", 272_000, 128_000],
    ["gpt-5", 272_000, 128_000],
    ["gpt-5-pro", 400_000, 272_000],
  ] as const)("%s", (model, contextTokens, maxOutputTokens) => {
    expect(lookupContextWindow("openai-api", model)).toEqual({ contextTokens, maxOutputTokens })
  })
})

describe("z.ai's 5.3 and 5.4 generation", () => {
  // Prod 2026-12-14: 847 `400`s in 7 days, z.ai refusing a `max_tokens` above 131,072 for glm-5.4
  // that no listing had told the client about.
  test.each(["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.3-flashx"])("%s", (model) => {
    expect(lookupContextWindow("zai", model)).toEqual({
      contextTokens: 1_000_000,
      maxOutputTokens: 131_072,
    })
  })
})
