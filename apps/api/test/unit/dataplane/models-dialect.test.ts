import { describe, expect, test } from "bun:test"
import type { ProviderId } from "@multi-ai-router/core"
import type { RoutableAccount, VerifiedKey } from "../../../src/services/dataplane"
import { reachableModel, reachableModels } from "../../../src/services/dataplane"
import type { PoolSnapshot } from "../../../src/services/routing"
import { account, catalog, health, NOW } from "./fixtures"

/**
 * `/v1/models` names, per model, the dialect to ask for it in. A client that guessed from the name
 * sent GPT models as openai-chat, and on a Codex subscription each step of its tool loop dropped the
 * model's encrypted reasoning; nothing on the wire told it which kind of account was behind the name.
 */

const KEY: VerifiedKey = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "test-key",
  prefix: "mar_live_test",
  scope: { kind: "all" },
  rateLimitRequests: null,
  rateLimitWindowSeconds: null,
  expiresAt: null,
}

type Billing = "subscription" | "metered" | "free"

const serving = (
  id: string,
  provider: ProviderId,
  billing: Billing,
  options: { models?: readonly string[]; cooling?: boolean; dialect?: "openai-chat" } = {},
) =>
  account(id, {
    provider,
    billing,
    ...(options.dialect === undefined ? {} : { dialect: options.dialect }),
    snapshot: {
      supportedModels: options.models ?? ["m"],
      ...(options.cooling === true
        ? {
            status: "cooling_down" as const,
            health: {
              consecutiveFailures: 1,
              inFlight: 0,
              recentTokens: 0,
              cooldownUntil: new Date(NOW.getTime() + 60_000),
            },
          }
        : {}),
    },
  })

function listed(accounts: RoutableAccount[], pools: PoolSnapshot[] = [], key = KEY) {
  const models = reachableModels(catalog(accounts, pools), health(), key, NOW)
  return Object.fromEntries(models.map((model) => [model.id, model.preferredDialect]))
}

const probed = (accounts: RoutableAccount[], id = "m") =>
  reachableModel(catalog(accounts), health(), KEY, id, NOW).preferredDialect

describe("the dialect to ask for a model in, failure case first", () => {
  test("a ChatGPT subscription is asked in anthropic, the ingress that carries its reasoning", () => {
    const accounts = [serving("codex", "openai-oauth", "subscription", { models: ["gpt-6.2-sol"] })]
    expect(listed(accounts)).toEqual({ "gpt-6.2-sol": "anthropic" })
    expect(probed(accounts, "gpt-6.2-sol")).toBe("anthropic")
  })

  test("every other account is asked in its own dialect", () => {
    expect(
      listed([
        serving("sub", "anthropic-oauth", "subscription", { models: ["claude-opus-5"] }),
        serving("key", "anthropic-api", "metered", { models: ["claude-haiku-5-5"] }),
        serving("nv", "nvidia", "free", { models: ["vendor/free-model"] }),
      ]),
    ).toMatchObject({
      "claude-opus-5": "anthropic",
      "claude-haiku-5-5": "anthropic",
      "vendor/free-model": "openai-chat",
    })
  })

  test("the class spent first decides, whatever the order the accounts were added in", () => {
    const metered = serving("api", "nvidia", "metered")
    const subscription = serving("sub", "openai-oauth", "subscription", { models: ["m"] })
    expect(listed([metered, subscription])).toEqual({ m: "anthropic" })
    expect(listed([subscription, metered])).toEqual({ m: "anthropic" })
    expect(probed([metered, subscription])).toBe("anthropic")
  })

  test("a cooldown never moves it: a client keeps its wire through a conversation", () => {
    const cooling = [
      serving("sub", "anthropic-compatible", "subscription", { cooling: true }),
      serving("api", "nvidia", "metered"),
    ]
    expect(listed(cooling)).toEqual({ m: "anthropic" })
    expect(probed(cooling)).toBe("anthropic")
  })

  test("an account outside the key's scope says nothing about itself", () => {
    const team: PoolSnapshot = {
      id: "team",
      name: "team",
      policy: "priority-failover",
      kind: "inference",
      members: [{ accountId: "api" }],
    }
    const accounts = [
      serving("sub", "anthropic-compatible", "subscription"),
      serving("api", "nvidia", "metered"),
    ]
    const key: VerifiedKey = { ...KEY, scope: { kind: "pools", poolIds: ["team"] } }
    expect(listed(accounts, [team], key)).toEqual({ m: "openai-chat" })
  })

  test("an id no account lists is answered from the accounts that would serve it", () => {
    expect(probed([serving("any", "nvidia", "metered", { models: [] })], "vendor/unlisted")).toBe(
      "openai-chat",
    )
  })
})
