import { describe, expect, test } from "bun:test"
import type { VerifiedKey } from "../../../src/services/dataplane"
import { reachableModel, reachableModels } from "../../../src/services/dataplane"
import type { PoolSnapshot } from "../../../src/services/routing"
import { account, catalog, health, NOW } from "./fixtures"

/**
 * `/v1/models` says, per model, the cheapest way this key can be served it right now — `subscription`,
 * `metered` or `free` — so a client ordering a ladder by cost (developerz.ai's `modelCostTier`) reads
 * the fact instead of guessing it from the key (plan 101, 25-auto-model-routing G4).
 */

const KEY_ALL: VerifiedKey = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "test-key",
  prefix: "mar_live_test",
  scope: { kind: "all" },
  rateLimitRequests: null,
  rateLimitWindowSeconds: null,
  expiresAt: null,
}

const KEY_TEAM: VerifiedKey = { ...KEY_ALL, scope: { kind: "pools", poolIds: ["team"] } }

const serving = (
  id: string,
  billing: "subscription" | "metered" | "free",
  models: readonly string[],
  status: "active" | "cooling_down" = "active",
) =>
  account(id, {
    provider: "zai",
    billing,
    snapshot: {
      supportedModels: models,
      status,
      ...(status === "cooling_down"
        ? {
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

const classes = (models: readonly { id: string; billingClass: string }[]) =>
  Object.fromEntries(models.map((model) => [model.id, model.billingClass]))

describe("billing class on the listing", () => {
  test("each model carries the cheapest class among the accounts serving it", () => {
    const models = reachableModels(
      catalog([
        serving("sub", "subscription", ["glm-5"]),
        serving("api", "metered", ["glm-5", "glm-5-air"]),
        serving("gift", "free", ["glm-5-air", "glm-5-flash"]),
      ]),
      health(),
      KEY_ALL,
      NOW,
    )
    expect(classes(models)).toEqual({
      "glm-5": "subscription",
      "glm-5-air": "metered",
      "glm-5-flash": "free",
    })
  })

  test("a subscription that cannot serve right now does not make the model look prepaid", () => {
    const models = reachableModels(
      catalog([
        serving("sub", "subscription", ["glm-5"], "cooling_down"),
        serving("api", "metered", ["glm-5"]),
      ]),
      health(),
      KEY_ALL,
      NOW,
    )
    expect(classes(models)).toEqual({ "glm-5": "metered" })
  })

  test("with no account able to serve right now, the cheapest one that will is named", () => {
    const models = reachableModels(
      catalog([serving("sub", "subscription", ["glm-5"], "cooling_down")]),
      health(),
      KEY_ALL,
      NOW,
    )
    expect(classes(models)).toEqual({ "glm-5": "subscription" })
  })

  test("a cost-tier pool with no free tail lists nothing only a free account serves", () => {
    const team: PoolSnapshot = {
      id: "team",
      name: "team",
      policy: "cost-tier",
      kind: "inference",
      members: [{ accountId: "api" }, { accountId: "gift" }],
    }
    const models = reachableModels(
      catalog(
        [serving("api", "metered", ["glm-5"]), serving("gift", "free", ["glm-5", "glm-5-flash"])],
        [team],
      ),
      health(),
      KEY_TEAM,
      NOW,
    )
    expect(classes(models)).toEqual({ "glm-5": "metered" })
  })

  test("the single-model probe answers the same class", () => {
    const model = reachableModel(
      catalog([serving("api", "metered", ["glm-5"]), serving("sub", "subscription", ["glm-5"])]),
      health(),
      KEY_ALL,
      "glm-5",
      NOW,
    )
    expect(model.billingClass).toBe("subscription")
  })
})

/**
 * `billing_class` is the cheapest class only, so a model a subscription serves with a metered
 * OpenRouter account behind it read `subscription` (claudes 0.5.0): nothing told the user a request
 * could be billed per token. `billing_classes` names every class that may serve it.
 */
const allClasses = (models: readonly { id: string; billingClasses: readonly string[] }[]) =>
  Object.fromEntries(models.map((model) => [model.id, model.billingClasses]))

describe("every billing class on the listing", () => {
  test("a subscription with a metered fallback names both, in spend order", () => {
    const models = reachableModels(
      catalog([
        serving("api", "metered", ["glm-5"]),
        serving("sub", "subscription", ["glm-5"]),
        serving("gift", "free", ["glm-5-flash"]),
      ]),
      health(),
      KEY_ALL,
      NOW,
    )
    expect(classes(models)).toEqual({ "glm-5": "subscription", "glm-5-flash": "free" })
    expect(allClasses(models)).toEqual({
      "glm-5": ["subscription", "metered"],
      "glm-5-flash": ["free"],
    })
  })

  test("a cooling account still counts: it serves again when its clock runs out", () => {
    const models = reachableModels(
      catalog([
        serving("sub", "subscription", ["glm-5"]),
        // The only metered account, and it is cooling: dropping cooling accounts loses `metered`.
        serving("api", "metered", ["glm-5"], "cooling_down"),
      ]),
      health(),
      KEY_ALL,
      NOW,
    )
    expect(allClasses(models)).toEqual({ "glm-5": ["subscription", "metered"] })
  })

  test("an account outside the key's scope adds no class", () => {
    const team: PoolSnapshot = {
      id: "team",
      name: "team",
      policy: "priority-failover",
      kind: "inference",
      members: [{ accountId: "sub" }],
    }
    const models = reachableModels(
      catalog(
        [serving("sub", "subscription", ["glm-5"]), serving("api", "metered", ["glm-5"])],
        [team],
      ),
      health(),
      KEY_TEAM,
      NOW,
    )
    expect(allClasses(models)).toEqual({ "glm-5": ["subscription"] })
  })

  test("the single-model probe names the cooling metered fallback too, not only today's candidates", () => {
    const model = reachableModel(
      catalog([
        serving("sub", "subscription", ["glm-5"]),
        serving("api", "metered", ["glm-5"], "cooling_down"),
      ]),
      health(),
      KEY_ALL,
      "glm-5",
      NOW,
    )
    expect(model.billingClass).toBe("subscription")
    expect(model.billingClasses).toEqual(["subscription", "metered"])
  })
})
