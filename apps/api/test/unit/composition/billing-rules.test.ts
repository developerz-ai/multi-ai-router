import { describe, expect, test } from "bun:test"
import { billingRulesFromEnv } from "../../../src/composition/billing-rules"
import { EnvValidationError, parseEnv } from "../../../src/config/env"
import { priceCeilingFor } from "../../../src/services/dataplane/price-ceiling"
import { SUBSCRIPTION_ONLY_SETTING } from "../../support/subscription-only-setting"

/** Parsed env -> what the billing rule is built from, without booting a server. */

const base: Record<string, string | undefined> = {
  DATABASE_URL: "postgres://router:router@postgres:5432/router",
  ADMIN_OIDC_ISSUER_URL: "https://sso.test",
  ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
  ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
  ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
}

describe("the OpenRouter price ceiling", () => {
  const DEV = "11111111-1111-4111-8111-111111111111"
  const APP = "22222222-2222-4222-8222-222222222222"
  const capped = {
    ...base,
    OPENROUTER_MAX_PRICE_KEYS: ` ${DEV} ,`,
    OPENROUTER_MAX_PRICE_PROMPT: "1",
    OPENROUTER_MAX_PRICE_COMPLETION: "5",
  }

  test("unset is today's behaviour: no rule reaches any request", () => {
    const rules = billingRulesFromEnv(parseEnv(base))
    expect(priceCeilingFor(rules.priceCeiling, { id: DEV })).toBeUndefined()
  })

  test("a listed key is capped, an unlisted one is not", () => {
    const rules = billingRulesFromEnv(parseEnv(capped))
    expect(priceCeilingFor(rules.priceCeiling, { id: DEV })).toEqual({
      prompt: 1,
      completion: 5,
    })
    expect(priceCeilingFor(rules.priceCeiling, { id: APP })).toBeUndefined()
    expect(priceCeilingFor(rules.priceCeiling, { id: APP, viaConnect: false })).toBeUndefined()
  })

  test("a key the console login handed out is capped unlisted, and only where a ceiling is set", () => {
    const handedOut = { id: APP, viaConnect: true }
    const on = billingRulesFromEnv(parseEnv(capped))
    expect(priceCeilingFor(on.priceCeiling, handedOut)).toEqual({ prompt: 1, completion: 5 })
    const off = billingRulesFromEnv(parseEnv(base))
    expect(priceCeilingFor(off.priceCeiling, handedOut)).toBeUndefined()
  })

  test("* caps every key, and the router's own requests, which hold none", () => {
    const every = parseEnv({ ...capped, OPENROUTER_MAX_PRICE_KEYS: " * " })
    const rules = billingRulesFromEnv(every)
    for (const key of [{ id: APP }, { id: DEV }, null])
      expect(priceCeilingFor(rules.priceCeiling, key)).toEqual({ prompt: 1, completion: 5 })
    // Named keys say nothing about a request nobody's key made.
    const named = billingRulesFromEnv(parseEnv(capped))
    expect(priceCeilingFor(named.priceCeiling, null)).toBeUndefined()
  })

  test("one half of the ceiling alone is a ceiling on that half", () => {
    const env = parseEnv({
      ...base,
      OPENROUTER_MAX_PRICE_KEYS: DEV,
      OPENROUTER_MAX_PRICE_PROMPT: "0.25",
    })
    expect(env.openRouterPriceCeiling?.ceiling).toEqual({ prompt: 0.25 })
    expect(
      parseEnv({ ...capped, OPENROUTER_MAX_PRICE_PROMPT: "0" }).openRouterPriceCeiling?.ceiling,
    ).toEqual({ prompt: 0, completion: 5 })
  })

  test.each([
    ["a ceiling with no key", { OPENROUTER_MAX_PRICE_PROMPT: "1" }],
    [
      "a ceiling with only blank keys",
      { OPENROUTER_MAX_PRICE_KEYS: " , ", OPENROUTER_MAX_PRICE_COMPLETION: "5" },
    ],
    ["keys with no ceiling", { OPENROUTER_MAX_PRICE_KEYS: DEV }],
  ])("%s is refused at boot", (_, extra) => {
    expect(() => parseEnv({ ...base, ...extra })).toThrow(EnvValidationError)
  })

  test.each([
    { OPENROUTER_MAX_PRICE_PROMPT: "-1" },
    { OPENROUTER_MAX_PRICE_PROMPT: "1e3" },
    { OPENROUTER_MAX_PRICE_COMPLETION: "five" },
    { OPENROUTER_MAX_PRICE_KEYS: "dev/alice" },
    { OPENROUTER_MAX_PRICE_KEYS: `*,${DEV}` },
  ])("a malformed value is refused at boot: %p", (extra) => {
    expect(() => parseEnv({ ...capped, ...extra })).toThrow(EnvValidationError)
  })
})

describe("SUBSCRIPTION_ONLY_MODELS", () => {
  const rules = (value?: string) =>
    billingRulesFromEnv(parseEnv({ ...base, SUBSCRIPTION_ONLY_MODELS: value }))

  test("unset, empty or blank is no rule, and nothing reads a price", () => {
    for (const value of [undefined, "", " , "]) {
      expect(rules(value).subscriptionOnly).toBeUndefined()
      expect(parseEnv({ ...base, SUBSCRIPTION_ONLY_MODELS: value }).readsOpenRouterPrices).toBe(
        false,
      )
    }
  })

  test("set, it reaches the rule, and the price list is read for it alone", () => {
    const set = "openai/*, GPT-*, !gpt-oss-*"
    expect(rules(set).subscriptionOnly?.("openai/gpt-6-luna")).toBe(true)
    expect(rules(set).subscriptionOnly?.("openai/gpt-oss-120b")).toBe(false)
    expect(parseEnv({ ...base, SUBSCRIPTION_ONLY_MODELS: set }).readsOpenRouterPrices).toBe(true)
  })

  test("the documented value boots and is held to the documented models", () => {
    const { subscriptionOnly } = rules(SUBSCRIPTION_ONLY_SETTING)
    expect(subscriptionOnly?.("openai/gpt-6-luna")).toBe(true)
    expect(subscriptionOnly?.("tencent/hy4-flash")).toBe(false)
  })

  test.each([
    "gpt-*-pro",
    "*gpt*",
    "!gpt-oss-*",
    "gpt-* claude-*",
    "!",
    // Quoted in a file that takes the quotes literally: every pattern, or the first and the last.
    '"openai/*,anthropic/*"',
    '"openai/*,o3"',
    "'o3'",
    'o1,"o3"',
    'openai/*,"gpt-*"',
    "`gpt-*`",
    "\u201cgpt-*\u201d",
    "gpt-*;claude-*",
    // A name is held to a pattern without its variant, version or alias mark.
    "openai/gpt-6:batch",
    "claude-haiku@*",
    "~openai/*",
  ])("a pattern that would match nothing, or not what it says, fails boot: %s", (value) => {
    expect(() => rules(value)).toThrow(EnvValidationError)
  })
})
