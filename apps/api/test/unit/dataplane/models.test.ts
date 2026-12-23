import { describe, expect, test } from "bun:test"
import type { ModelDescriptor } from "@multi-ai-router/core"
import { isRouterError, ModelNotFoundError } from "@multi-ai-router/core"
import {
  CODEX_MODEL_FAMILY,
  codexModelListing,
} from "../../../src/providers/drivers/openai-oauth-models"
import type { ReachableModelsCatalog, VerifiedKey } from "../../../src/services/dataplane"
import { reachableModel, reachableModels } from "../../../src/services/dataplane"
import { catalogEntry } from "../../../src/services/models/entries"
import type { PoolSnapshot } from "../../../src/services/routing"
import { account, catalog, health, NOW } from "./fixtures"

/**
 * The `/v1/models` listing.
 *
 * The rule under test is that the listing and the router must agree: a model that appears here
 * has to be one a request can actually be served by. Advertising a model no account can serve
 * turns a configuration problem into a 503 the client had no way to anticipate.
 */

function keyWithFullScope(): VerifiedKey {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "test-key",
    prefix: "mar_live_test",
    scope: { kind: "all" },
    rateLimitRequests: null,
    rateLimitWindowSeconds: null,
    expiresAt: null,
  }
}

describe("reachableModels", () => {
  test("advertises the requested-side alias name, not the upstream one", () => {
    const models = reachableModels(
      catalog([account("a", { modelAliases: { sonnet: "glm-4.7" } })]),
      health(),
      keyWithFullScope(),
      NOW,
    )
    expect(models.map((model) => model.id)).toEqual(["sonnet"])
  })

  test.each([["disabled"], ["exhausted"], ["needs_reauth"]] as const)(
    "a %s account advertises nothing — the listing would otherwise promise a 503",
    (status) => {
      const models = reachableModels(
        catalog([account("a", { modelAliases: { sonnet: "glm-4.7" }, snapshot: { status } })]),
        health(),
        keyWithFullScope(),
        NOW,
      )
      expect(models).toEqual([])
    },
  )

  test("a cooling_down account still advertises — that block clears on a clock", () => {
    // Deliberately the opposite of the case above. A cooldown is measured in minutes, and a
    // model blinking out of a client's catalog and back is worse than a brief retry.
    const models = reachableModels(
      catalog([
        account("a", { modelAliases: { sonnet: "glm-4.7" }, snapshot: { status: "cooling_down" } }),
      ]),
      health(),
      keyWithFullScope(),
      NOW,
    )
    expect(models.map((model) => model.id)).toEqual(["sonnet"])
  })

  test("a healthy account keeps a model a blocked one also offered", () => {
    const models = reachableModels(
      catalog([
        account("blocked", {
          modelAliases: { sonnet: "glm-4.7" },
          snapshot: { status: "exhausted" },
        }),
        account("live", { modelAliases: { sonnet: "glm-4.7" }, provider: "zai" }),
      ]),
      health(),
      keyWithFullScope(),
      NOW,
    )
    // An alias row says what it resolves to under the operator's own map — information only.
    expect(models).toEqual([
      {
        id: "sonnet",
        owner: "zai",
        resolvedModel: "glm-4.7",
        // No sweep yet: the shipped table's size for what the alias is sent as.
        contextTokens: 204_800,
        maxOutputTokens: 131_072,
        billingClass: "metered",
        billingClasses: ["metered"],
        preferredDialect: "anthropic",
      },
    ])
  })

  test("an account declaring no models contributes no name rather than inventing a catalog", () => {
    expect(reachableModels(catalog([account("a")]), health(), keyWithFullScope(), NOW)).toEqual([])
  })

  test("a declared model set is what a normal deployment advertises — no alias map required", () => {
    // The bug this column closed: `supportedModels` was declared by routing and written by
    // nothing, so an operator with no alias map got `data: []` and a tool with an empty picker.
    const models = reachableModels(
      catalog([
        account("a", { snapshot: { supportedModels: ["claude-opus-5", "claude-haiku-5"] } }),
      ]),
      health(),
      keyWithFullScope(),
      NOW,
    )
    expect(models).toEqual([
      {
        id: "claude-haiku-5",
        owner: "anthropic-api",
        resolvedModel: null,
        contextTokens: null,
        maxOutputTokens: null,
        billingClass: "metered",
        billingClasses: ["metered"],
        preferredDialect: "anthropic",
      },
      {
        id: "claude-opus-5",
        owner: "anthropic-api",
        resolvedModel: null,
        // No sweep yet, and the shipped table has a row for this id (none for the haiku above).
        contextTokens: 1_000_000,
        maxOutputTokens: 128_000,
        billingClass: "metered",
        billingClasses: ["metered"],
        preferredDialect: "anthropic",
      },
    ])
  })

  test("an alias pointing outside the declared set is not advertised — the listing never promises a 503", () => {
    const models = reachableModels(
      catalog([
        account("a", {
          modelAliases: { sonnet: "glm-4.7" },
          snapshot: { supportedModels: ["glm-4.6"] },
        }),
      ]),
      health(),
      keyWithFullScope(),
      NOW,
    )
    expect(models.map((model) => model.id)).toEqual(["glm-4.6"])
  })

  test("a model listed by one account is reachable, as an actual request for it proves", () => {
    // Listing and routing are one rule: everything advertised must resolve, and it is asserted
    // here against the real selection path rather than against a second copy of the derivation.
    const only = catalog([account("a", { snapshot: { supportedModels: ["glm-4.6"] } })])
    for (const model of reachableModels(only, health(), keyWithFullScope(), NOW)) {
      expect(reachableModel(only, health(), keyWithFullScope(), model.id, NOW)).toEqual(model)
    }
  })
})

/** A warm catalog holding fixed rows, keyed the way the real store keys them. */
function warm(rows: Readonly<Record<string, readonly ModelDescriptor[]>>): ReachableModelsCatalog {
  return {
    modelsOf: (accountId) => rows[accountId] ?? [],
    describe: (accountId, upstream) =>
      (rows[accountId] ?? []).find((row) => row.id.toLowerCase() === upstream.toLowerCase()) ??
      null,
  }
}

function sized(id: string, contextTokens: number | null, maxOutputTokens: number | null) {
  return {
    id,
    contextTokens,
    maxOutputTokens,
    contextSource: contextTokens === null ? null : ("upstream" as const),
    listingSource: "upstream" as const,
    resolvedModel: null,
  }
}

describe("model sizes on the listing", () => {
  test("each name carries the window its account's catalog states for the upstream id it sends", () => {
    const models = reachableModels(
      catalog([account("a", { modelAliases: { sonnet: "glm-4.7" }, provider: "zai" })]),
      health(),
      keyWithFullScope(),
      NOW,
      warm({ a: [sized("glm-4.7", 200_000, 128_000)] }),
    )
    expect(models).toEqual([
      {
        id: "sonnet",
        owner: "zai",
        resolvedModel: "glm-4.7",
        contextTokens: 200_000,
        maxOutputTokens: 128_000,
        billingClass: "metered",
        billingClasses: ["metered"],
        preferredDialect: "anthropic",
      },
    ])
  })

  test("across accounts a known size beats an unknown one, and the smallest known one stands", () => {
    const models = reachableModels(
      catalog([
        account("unswept", { snapshot: { supportedModels: ["m"] } }),
        account("swept", { snapshot: { supportedModels: ["m"] } }),
        account("later", { snapshot: { supportedModels: ["m"] } }),
      ]),
      health(),
      keyWithFullScope(),
      NOW,
      warm({ swept: [sized("m", 131_072, null)], later: [sized("m", 64_000, 8_192)] }),
    )
    // A request may land on any of them, so only the smallest known window is safe to plan by
    // (plan 101, 13.15 — the rule `/v1/catalog` folds by); the ceiling only `later` knew.
    expect(models[0]).toMatchObject({ contextTokens: 64_000, maxOutputTokens: 8_192 })
  })

  test("a probe states the size the listing states, a cooling sibling's included", () => {
    const at = (status: "active" | "cooling_down") =>
      catalog([
        account("large", { snapshot: { supportedModels: ["m"] } }),
        account("small", { snapshot: { supportedModels: ["m"], status } }),
      ])
    const sizes = warm({ large: [sized("m", 204_800, 8_192)], small: [sized("m", 128_000, null)] })

    for (const accounts of [at("active"), at("cooling_down")]) {
      const probed = reachableModel(accounts, health(), keyWithFullScope(), "m", NOW, sizes)
      const [listed] = reachableModels(accounts, health(), keyWithFullScope(), NOW, sizes)
      expect(probed).toMatchObject({ contextTokens: 128_000, maxOutputTokens: 8_192 })
      expect(probed).toEqual({ ...(listed as NonNullable<typeof listed>) })
    }
  })

  test("a model nothing sized stays null — never a default", () => {
    const [model] = reachableModels(
      catalog([account("a", { snapshot: { supportedModels: ["m"] } })]),
      health(),
      keyWithFullScope(),
      NOW,
      warm({}),
    )
    expect(model).toMatchObject({ contextTokens: null, maxOutputTokens: null })
  })

  test("a probe for a passthrough account's undeclared id still reports what its upstream listed", () => {
    const model = reachableModel(
      catalog([account("a")]),
      health(),
      keyWithFullScope(),
      "listed-upstream",
      NOW,
      warm({ a: [sized("listed-upstream", 1_000_000, 64_000)] }),
    )
    expect(model).toMatchObject({ contextTokens: 1_000_000, maxOutputTokens: 64_000 })
  })
})

describe("reachableModel", () => {
  test("finds the requested-side alias name and names its owner", () => {
    const model = reachableModel(
      catalog([account("a", { modelAliases: { sonnet: "glm-4.7" }, provider: "zai" })]),
      health(),
      keyWithFullScope(),
      "sonnet",
      NOW,
    )
    expect(model).toEqual({
      id: "sonnet",
      owner: "zai",
      resolvedModel: "glm-4.7",
      contextTokens: 204_800,
      maxOutputTokens: 131_072,
      billingClass: "metered",
      billingClasses: ["metered"],
      preferredDialect: "anthropic",
    })
  })

  test("a passthrough account (no declared models) still answers a probe for any id", () => {
    // Deliberately the opposite of the listing's rule: the listing can't enumerate a name it
    // never declared, but an actual routing attempt for that name would still be served.
    const model = reachableModel(
      catalog([account("a")]),
      health(),
      keyWithFullScope(),
      "whatever-the-client-asked-for",
      NOW,
    )
    expect(model).toEqual({
      id: "whatever-the-client-asked-for",
      owner: "anthropic-api",
      resolvedModel: null,
      contextTokens: null,
      maxOutputTokens: null,
      billingClass: "metered",
      billingClasses: ["metered"],
      preferredDialect: "anthropic",
    })
  })

  test("throws ModelNotFoundError, naming the scope-aware reason, when no account can serve it", () => {
    let caught: unknown
    try {
      reachableModel(
        catalog([account("a", { snapshot: { status: "exhausted" } })]),
        health(),
        keyWithFullScope(),
        "sonnet",
        NOW,
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ModelNotFoundError)
    expect(isRouterError(caught)).toBe(true)
    expect((caught as ModelNotFoundError).status).toBe(404)
    expect((caught as ModelNotFoundError).message).toContain("sonnet")
  })

  test("a model whose every account is cooling is still reachable, as the listing says", () => {
    // Slice 17 model sweep: the listing kept `sonnet` and a request for it answered `429` with a
    // `Retry-After`, while this probe answered `404` — three answers about one model. A cooldown
    // clears on a clock; the model has not gone anywhere.
    const cooling = catalog([
      account("a", { modelAliases: { sonnet: "glm-4.7" }, snapshot: { status: "cooling_down" } }),
      account("b", {
        modelAliases: { sonnet: "glm-4.7" },
        billing: "subscription",
        snapshot: { status: "cooling_down" },
      }),
    ])
    const listed = reachableModels(cooling, health(), keyWithFullScope(), NOW)
    const model = reachableModel(cooling, health(), keyWithFullScope(), "sonnet", NOW)

    expect(listed.map((row) => row.id)).toEqual(["sonnet"])
    expect(model).toEqual({ ...(listed[0] as (typeof listed)[number]) })
  })

  test("a model only a cooling account would serve is not reachable when it does not serve it", () => {
    expect(() =>
      reachableModel(
        catalog([
          account("a", { snapshot: { status: "cooling_down", supportedModels: ["other"] } }),
        ]),
        health(),
        keyWithFullScope(),
        "sonnet",
        NOW,
      ),
    ).toThrow(ModelNotFoundError)
  })

  test("`free` resolves as a request for it does: a free id, never a billed passthrough", () => {
    // Slice 17 model sweep: the probe ran an ordinary selection on the literal name `free`, so a
    // passthrough metered account answered `200` with `billing_class: metered` — a paid route a
    // request for `free` never takes — and an account giving a ranked id away answered `404`.
    const gemma = "google/gemma-4-31b-it:free"
    const free = account("f", {
      provider: "openrouter",
      billing: "free",
      snapshot: { supportedModels: [gemma] },
    })
    const passthrough = account("m", { provider: "openrouter" })

    expect(
      reachableModel(catalog([passthrough, free]), health(), keyWithFullScope(), "free", NOW),
    ).toEqual({
      id: "free",
      owner: "openrouter",
      resolvedModel: gemma,
      contextTokens: null,
      maxOutputTokens: null,
      billingClass: "free",
      billingClasses: ["free"],
      preferredDialect: "openai-chat",
    })
    expect(() =>
      reachableModel(catalog([passthrough]), health(), keyWithFullScope(), "free", NOW),
    ).toThrow(ModelNotFoundError)
  })

  test("an out-of-scope key sees nothing to reach, same as the listing would", () => {
    const scopedKey: VerifiedKey = {
      ...keyWithFullScope(),
      scope: { kind: "accounts", accountIds: [] },
    }

    expect(() =>
      reachableModel(catalog([account("a")]), health(), scopedKey, "sonnet", NOW),
    ).toThrow(ModelNotFoundError)
  })
})

/**
 * The catalog is the second half of the pool-overflow scope leak: an overflow the pool does not
 * hold would not only be spendable by a key scoped to that pool, its models would be advertised
 * to that key as well. Reachability here is the same intersection selection uses, so closing it
 * in `services/routing/scope.ts` has to close it here too.
 */
describe("a pool's overflow and the catalog", () => {
  const KEY_SCOPED_TO_TEAM: VerifiedKey = {
    ...keyWithFullScope(),
    scope: { kind: "pools", poolIds: ["team"] },
  }

  /** Declared models, so neither account is a passthrough that answers any probe. */
  const serving = (id: string, model: string) =>
    account(id, { provider: "zai", snapshot: { supportedModels: [model] } })

  const team = (memberIds: readonly string[]): PoolSnapshot => ({
    id: "team",
    name: "team",
    policy: "sticky",
    kind: "inference",
    members: memberIds.map((accountId) => ({ accountId })),
    overflowAccountId: "corp",
  })

  const accounts = [serving("sub", "sonnet"), serving("corp", "corp-only-model")]

  test("an overflow the pool does not hold advertises nothing to a key scoped to that pool", () => {
    const models = reachableModels(
      catalog(accounts, [team(["sub"])]),
      health(),
      KEY_SCOPED_TO_TEAM,
      NOW,
    )
    expect(models.map((model) => model.id)).toEqual(["sonnet"])
  })

  test("a probe for that overflow's model is a 404, not a route to it", () => {
    expect(() =>
      reachableModel(
        catalog(accounts, [team(["sub"])]),
        health(),
        KEY_SCOPED_TO_TEAM,
        "corp-only-model",
        NOW,
      ),
    ).toThrow(ModelNotFoundError)
  })

  test("an overflow the pool does hold advertises normally — it is a member", () => {
    const models = reachableModels(
      catalog(accounts, [team(["sub", "corp"])]),
      health(),
      KEY_SCOPED_TO_TEAM,
      NOW,
    )
    expect(models.map((model) => model.id)).toEqual(["corp-only-model", "sonnet"])
  })
})

/**
 * Prod 2026-12-14: `gpt-6.2-astra` was listed as resolving to a DeepSeek model because a last-rung
 * metered account aliased the name, while the ChatGPT subscriptions serving it under its own name
 * took all but 2 of 132,400 attempts. A picker that collapses an alias onto what it names then
 * shows the wrong model.
 */
describe("what a name resolves to when the accounts serving it disagree", () => {
  const native = () =>
    account("native", {
      provider: "openai-oauth",
      snapshot: { supportedModels: ["gpt-6.2-astra"], priority: 0 },
    })
  const aliased = () =>
    account("aliased", {
      provider: "openrouter",
      modelAliases: { "gpt-6.2-astra": "deepseek/deepseek-v4.1-flash" },
      snapshot: { priority: 9 },
    })

  test.each([
    ["native first in the catalog", () => [native(), aliased()]],
    ["the alias first in the catalog", () => [aliased(), native()]],
  ] as const)("is the serving account's word: %s", (_order, accounts) => {
    const args = [catalog(accounts()), health(), keyWithFullScope()] as const
    const listed = reachableModels(...args, NOW).find((model) => model.id === "gpt-6.2-astra")
    const probed = reachableModel(...args, "gpt-6.2-astra", NOW)

    expect(probed.resolvedModel).toBeNull()
    expect(listed?.resolvedModel).toBeNull()
  })

  test("an account that serves the name without listing it still sends it as itself", () => {
    const unlisted = account("native", {
      provider: "openai-oauth",
      snapshot: { priority: 0 },
    })
    const args = [catalog([unlisted, aliased()]), health(), keyWithFullScope()] as const
    const listed = reachableModels(...args, NOW).find((model) => model.id === "gpt-6.2-astra")
    expect(listed?.resolvedModel).toBeNull()
  })

  test("an alias every serving account agrees on is still stated", () => {
    const models = reachableModels(
      catalog([
        account("a", { modelAliases: { sonnet: "glm-4.7" } }),
        account("b", { modelAliases: { sonnet: "glm-4.7" }, provider: "zai" }),
      ]),
      health(),
      keyWithFullScope(),
      NOW,
    )
    expect(models[0]?.resolvedModel).toBe("glm-4.7")
  })
})

/**
 * Owner direction, 2026-12-14: model ids and their numbers come from the provider's live listing,
 * so a new model or a changed size needs no router release. Through 2.92 a ChatGPT subscription
 * listed only the names an operator had written into `supportedModels`, and a model OpenAI added
 * waited for a person to promote it.
 */
describe("a flat-plan account lists what its provider's listing says", () => {
  // As `catalog/load.ts` builds it: the provider's own model family rides the snapshot.
  const codex = () =>
    account("codex", {
      provider: "openai-oauth",
      billing: "subscription",
      snapshot: { modelFamily: CODEX_MODEL_FAMILY },
    })
  /** The sweep's own path: the driver's reader, then the catalog row it becomes. */
  const swept = (models: readonly Record<string, unknown>[]): readonly ModelDescriptor[] =>
    (codexModelListing.read({ models }) ?? []).map((entry) => {
      const stored = catalogEntry("openai-oauth", entry)
      return { ...stored, id: stored.modelId }
    })
  const listing = (rows: readonly ModelDescriptor[]) =>
    reachableModels(
      catalog([codex()]),
      health(),
      keyWithFullScope(),
      NOW,
      warm({ codex: rows }),
    ).map((model) => [
      model.id,
      model.contextTokens,
      model.maxOutputTokens,
      model.reasoning?.effort,
    ])

  test("an id this build has never seen, and a changed number, appear with no code change", () => {
    const levels = [{ effort: "low" }, { effort: "extreme" }]
    const first = swept([
      { slug: "gpt-6.3-astra", context_window: 272_000, max_context_window: 872_000 },
    ])
    expect(listing(first)).toEqual([["gpt-6.3-astra", 872_000, null, undefined]])

    const next = swept([
      { slug: "gpt-6.3-astra", context_window: 272_000, max_context_window: 1_500_000 },
      { slug: "gpt-9-nova", context_window: 2_000_000, supported_reasoning_levels: levels },
    ])
    expect(listing(next)).toEqual([
      ["gpt-6.3-astra", 1_500_000, null, undefined],
      ["gpt-9-nova", 2_000_000, null, ["low", "extreme"]],
    ])
  })

  test("a listed id outside the provider's own family is not offered", () => {
    expect(listing(swept([{ slug: "text-embedding-9", context_window: 8_000 }]))).toEqual([])
  })

  test("an operator's declared model set still narrows it", () => {
    const narrowed = account("codex", {
      provider: "openai-oauth",
      billing: "subscription",
      snapshot: { supportedModels: ["gpt-6.3-astra"] },
    })
    const rows = swept([
      { slug: "gpt-6.3-astra", max_context_window: 872_000 },
      { slug: "gpt-9-nova", max_context_window: 2_000_000 },
    ])
    const models = reachableModels(
      catalog([narrowed]),
      health(),
      keyWithFullScope(),
      NOW,
      warm({ codex: rows }),
    )
    expect(models.map((model) => model.id)).toEqual(["gpt-6.3-astra"])
  })

  test("a metered passthrough's discovered models stay on /v1/catalog", () => {
    const metered = account("codex", { provider: "openai-oauth", billing: "metered" })
    const rows = swept([{ slug: "gpt-9-nova", max_context_window: 2_000_000 }])
    expect(
      reachableModels(catalog([metered]), health(), keyWithFullScope(), NOW, warm({ codex: rows })),
    ).toEqual([])
  })
})
