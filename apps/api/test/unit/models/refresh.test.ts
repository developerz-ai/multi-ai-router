import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { AccountRow, ModelCatalogEntry } from "@multi-ai-router/db"
import { httpDriver } from "../../../src/providers"
import { isRefreshable, refreshAccountCatalog } from "../../../src/services/models"
import { accountRow as durableAccountRow } from "../../support/account-row"

/**
 * One account's catalog refresh: what it asks, what it writes, and — most importantly — what it
 * refuses to touch.
 *
 * The line this file guards is the one the whole feature rests on. `accounts.supported_models`
 * gates routing, and a catalog that rewrote it on a timer could *remove* a name mid-deployment.
 * This refresh writes `model_catalog` alone, which nothing in selection reads — so an upstream
 * retiring a model changes what the listing *says* and never where a request lands. Since
 * 2026-11-30 the sweep may also **extend** a non-empty `supported_models` with newly listed ids,
 * but as its own add-only step (`services/accounts/auto-add-models.ts`) through the one writer;
 * this refresh only hands it the ids it listed. Its deps carry no `supported_models` writer at
 * all, and a test that gave it one would let a listing remove routing names again.
 */

const NOW = new Date("2026-07-28T12:00:00.000Z")

function accountRow(overrides: Partial<AccountRow> = {}): AccountRow {
  return durableAccountRow({
    id: "acc-1",
    label: "acc-1",
    provider: "zai",
    status: "active",
    authMaterial: "plaintext-key",
    configDir: null,
    tokenExpiresAt: null,
    lastUsedAt: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    billing: "metered",
    weight: 100,
    priority: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  })
}

function harness(body: unknown, status = 200) {
  const writes: { accountId: string; rows: readonly ModelCatalogEntry[]; at: Date }[] = []
  let calls = 0

  const deps = {
    catalog: {
      replaceForAccount: async (
        accountId: string,
        rows: readonly ModelCatalogEntry[],
        at: Date,
      ) => {
        writes.push({ accountId, rows, at })
      },
    },
    cipher: { decrypt: (envelope: string) => envelope },
    timeoutMs: 5_000,
    fetch: async () => {
      calls += 1
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })
    },
  }

  return { deps, writes, calls: () => calls }
}

describe("refreshing one account's catalog", () => {
  test("writes what the upstream listed, sized from the shipped table where it said nothing", async () => {
    const { deps, writes } = harness({
      data: [{ id: "glm-4.6", object: "model" }, { id: "glm-5.2" }],
    })

    const outcome = await refreshAccountCatalog(deps, accountRow(), NOW)

    // The listed ids travel back for the sweep's add-only step; the only write here is the catalog.
    expect(outcome).toEqual({ kind: "refreshed", models: 2, listed: ["glm-4.6", "glm-5.2"] })
    expect(Object.keys(deps).sort()).toEqual(["catalog", "cipher", "fetch", "timeoutMs"])
    expect(writes).toHaveLength(1)
    expect(writes[0]?.rows).toEqual([
      {
        modelId: "glm-4.6",
        contextTokens: 204_800,
        maxOutputTokens: 131_072,
        contextSource: "shipped",
        listingSource: "upstream",
        resolvedModel: null,
      },
      {
        modelId: "glm-5.2",
        contextTokens: 1_048_576,
        maxOutputTokens: 131_072,
        contextSource: "shipped",
        listingSource: "upstream",
        resolvedModel: null,
      },
    ])
    expect(writes[0]?.at).toEqual(NOW)
  })

  /**
   * The opposite of the discover button, and deliberately so. There, `[]` would tell *routing* the
   * account serves nothing, which is why it is refused. Here the table only describes, so an
   * upstream that now lists nothing is a fact worth recording rather than one to suppress.
   */
  test("an empty listing is recorded rather than suppressed", async () => {
    const { deps, writes } = harness({ data: [] })

    expect(await refreshAccountCatalog(deps, accountRow(), NOW)).toEqual({
      kind: "refreshed",
      models: 0,
      listed: [],
    })
    expect(writes[0]?.rows).toEqual([])
  })

  test("a failed listing leaves the previous catalog alone", async () => {
    const { deps, writes } = harness({ error: { message: "nope" } }, 401)

    const outcome = await refreshAccountCatalog(deps, accountRow(), NOW)

    expect(outcome).toMatchObject({ kind: "failed", reason: "discovery_failed" })
    // A stale description beats an empty one, and the credential's health is the health path's job.
    expect(writes).toEqual([])
  })

  /**
   * The prod symptom: an hourly `reason: "discovery_failed"` warn with nothing beside it, so nobody
   * could say whether the endpoint was down, the key was dead, or the path did not exist. The
   * listing always knew; the refresh dropped it.
   */
  test("a failure says why, not only that — the status travels to whoever logs it", async () => {
    const { deps } = harness({ error: { message: "nope" } }, 500)

    const outcome = await refreshAccountCatalog(deps, accountRow(), NOW)

    expect(outcome.kind).toBe("failed")
    if (outcome.kind !== "failed") return
    expect(outcome.reason).toBe("discovery_failed")
    expect(outcome.detail).toContain("500")
  })

  test("the detail never carries the credential or the upstream's body", async () => {
    const { deps } = harness({ error: { message: "bad key plaintext-key" } }, 401)

    const outcome = await refreshAccountCatalog(deps, accountRow(), NOW)

    expect(JSON.stringify(outcome)).not.toContain("plaintext-key")
  })

  test("a dead credential stays a failure — only a missing listing is a skip", async () => {
    for (const status of [401, 403, 429, 500, 503]) {
      const { deps } = harness({ error: { message: "nope" } }, status)
      expect((await refreshAccountCatalog(deps, accountRow(), NOW)).kind).toBe("failed")
    }
  })

  /**
   * An OpenAI-compatible endpoint that serves only `/chat/completions` answers `GET /models` with
   * 404 or 405, every hour, forever. That is the endpoint's shape, not an incident.
   */
  test("an endpoint with no model listing is skipped rather than failed, and nothing is written", async () => {
    for (const status of [404, 405]) {
      const { deps, writes } = harness({ error: { message: "not found" } }, status)

      const outcome = await refreshAccountCatalog(
        deps,
        accountRow({ provider: "openai-compatible", baseUrl: "https://qwen.example/v1" }),
        NOW,
      )

      expect(outcome.kind).toBe("skipped")
      if (outcome.kind !== "skipped") return
      expect(outcome.reason).toBe("http:no-model-listing")
      // A mistyped base URL answers 404 too, so the status stays readable.
      expect(outcome.detail).toContain(String(status))
      expect(writes).toEqual([])
    }
  })

  /**
   * The subscription path is its own module (`subscription-refresh.test.ts`); what this asserts is
   * the seam: a runtime with no SDK lister never opens a socket for a subscription and never fails
   * the account over it.
   */
  test("a Claude subscription under a runtime with no lister is skipped, not fetched", async () => {
    const { deps, writes, calls } = harness({ data: [] })

    const outcome = await refreshAccountCatalog(
      deps,
      accountRow({ provider: "anthropic-oauth", configDir: "/data/claude/acc-1" }),
      NOW,
    )

    expect(outcome).toEqual({ kind: "skipped", reason: "agent-sdk:no-lister" })
    expect(calls()).toBe(0)
    expect(writes).toEqual([])
  })

  test("a subscription that needs re-auth is not asked — spawning the CLI to be told so is not free", async () => {
    const { deps, writes } = harness({ data: [] })

    const outcome = await refreshAccountCatalog(
      deps,
      accountRow({ provider: "anthropic-oauth", status: "needs_reauth" }),
      NOW,
    )

    expect(outcome).toEqual({ kind: "skipped", reason: "agent-sdk:needs-reauth" })
    expect(writes).toEqual([])
  })

  // Prod 2026-12-25: an OpenRouter account that declares no models served `anthropic/claude-opus-5.6`
  // when asked by name, and no listing had ever named one of its models: the sweep skipped it.
  test("an aggregator's account that declares no models serves them all, so all are kept", async () => {
    expect(httpDriver("openrouter")?.catalogSweep).toBe("declared")
    const listing = {
      data: [{ id: "vendor/one", context_length: 1_000 }, { id: "vendor/two" }],
    }
    for (const modelAliases of [null, { cheap: "vendor/one" }]) {
      const { deps, writes, calls } = harness(listing)
      const outcome = await refreshAccountCatalog(
        deps,
        accountRow({ provider: "openrouter", modelAliases }),
        NOW,
      )

      expect(outcome).toMatchObject({ kind: "refreshed", models: 2 })
      expect(writes[0]?.rows.map((row) => row.modelId)).toEqual(["vendor/one", "vendor/two"])
      expect(calls()).toBe(1)
    }
  })

  test("an aggregator's account keeps only the models it names, at their live sizes", async () => {
    const row = (id: string, context: number, output: number) => ({
      id,
      context_length: 1,
      top_provider: { context_length: context, max_completion_tokens: output },
    })
    const { deps, writes } = harness({
      data: [
        row("vendor/declared", 1_048_576, 393_216),
        row("vendor/alias-target", 262_144, 65_536),
        row("vendor/routed", 524_288, 32_768),
        row("vendor/never-chosen", 8_192, 4_096),
      ],
    })

    await refreshAccountCatalog(
      deps,
      accountRow({
        provider: "openrouter",
        supportedModels: ["vendor/declared", "vendor/retired", "vendor/routed:floor"],
        modelAliases: { cheap: "vendor/alias-target" },
      }),
      NOW,
    )

    const sizes = writes[0]?.rows.map((kept) => [
      kept.modelId,
      kept.contextTokens,
      kept.maxOutputTokens,
      kept.contextSource,
    ])
    expect(sizes).toEqual([
      ["vendor/alias-target", 262_144, 65_536, "upstream"],
      ["vendor/declared", 1_048_576, 393_216, "upstream"],
      // `:floor` is never listed: the base's row is what sizes it.
      ["vendor/routed", 524_288, 32_768, "upstream"],
    ])
  })

  test("a listing also says when each model was published, where it dates any", async () => {
    const body = { data: [{ id: "vendor/x-4", created: 1_794_838_706 }, { id: "vendor/x-4.1" }] }
    const openrouter = accountRow({ provider: "openrouter", supportedModels: ["vendor/x-4"] })

    expect(await refreshAccountCatalog(harness(body).deps, openrouter, NOW)).toEqual({
      kind: "refreshed",
      models: 1,
      listed: ["vendor/x-4", "vendor/x-4.1"],
      listedAt: new Map([["vendor/x-4", 1_794_838_706]]),
    })
    const undated = { data: [{ id: "vendor/x-4" }] }
    expect(await refreshAccountCatalog(harness(undated).deps, openrouter, NOW)).not.toHaveProperty(
      "listedAt",
    )
  })

  // Non-negotiable 12: the sweep's eligibility is the driver's word, never a provider id here.
  test("no provider id is named anywhere in services/models", () => {
    const dir = join(import.meta.dir, "../../../src/services/models")
    const sources = readdirSync(dir, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith(".ts") && !name.startsWith("windows"))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const source = readFileSync(join(dir, name), "utf8")
      expect({ name, hit: /["']openrouter["']/.test(source) }).toEqual({ name, hit: false })
    }
  })

  test("the operator's own off switch outranks every other reason", async () => {
    const { deps } = harness({ data: [] })

    // Disabled *and* an aggregator: the reason names the rule that actually fired first.
    expect(
      await refreshAccountCatalog(
        deps,
        accountRow({ provider: "openrouter", status: "disabled" }),
        NOW,
      ),
    ).toEqual({ kind: "skipped", reason: "account:disabled" })
  })
})

describe("an account holding nothing to ask with", () => {
  test("an unfinished ChatGPT login is skipped, never a failure that keeps the sweep partial", async () => {
    const { deps, writes, calls } = harness({ data: [] })
    const pending = accountRow({
      provider: "openai-oauth",
      status: "needs_reauth",
      authMaterial: null,
    })

    expect(await refreshAccountCatalog(deps, pending, NOW)).toEqual({
      kind: "skipped",
      reason: "http:no-credential",
    })
    expect(calls()).toBe(0)
    expect(writes).toHaveLength(0)
  })

  test("a provider that authenticates nobody is still asked", async () => {
    const { deps, calls } = harness({ data: [{ id: "llama3.2" }] })
    const local = accountRow({
      provider: "ollama",
      authMaterial: null,
      baseUrl: "http://ollama:11434/v1",
    })

    expect((await refreshAccountCatalog(deps, local, NOW)).kind).toBe("refreshed")
    expect(calls()).toBe(1)
  })
})

describe("which accounts are refreshable at all", () => {
  test("an ordinary HTTP account is, and so is an aggregator's that names no model", () => {
    expect(isRefreshable(accountRow({ provider: "zai", status: "active" }))).toBe(true)
    expect(isRefreshable(accountRow({ provider: "openrouter", status: "active" }))).toBe(true)
  })

  test("a blocked credential still has a catalog — only `disabled` is excluded", () => {
    expect(isRefreshable(accountRow({ provider: "zai", status: "exhausted" }))).toBe(true)
    expect(isRefreshable(accountRow({ provider: "zai", status: "needs_reauth" }))).toBe(true)
    expect(isRefreshable(accountRow({ provider: "zai", status: "cooling_down" }))).toBe(true)
    expect(isRefreshable(accountRow({ provider: "zai", status: "disabled" }))).toBe(false)
  })

  /**
   * A subscription is asked through the Agent SDK's handshake, which spawns the CLI. Free of tokens,
   * not free of a process — so a credential already known to be dead is left alone until a human
   * reconnects it, where an HTTP account's listing is a GET cheap enough to keep trying.
   */
  test("a Claude subscription is refreshable unless it needs re-auth or is disabled", () => {
    expect(isRefreshable(accountRow({ provider: "anthropic-oauth", status: "active" }))).toBe(true)
    expect(isRefreshable(accountRow({ provider: "anthropic-oauth", status: "cooling_down" }))).toBe(
      true,
    )
    expect(isRefreshable(accountRow({ provider: "anthropic-oauth", status: "exhausted" }))).toBe(
      true,
    )
    expect(isRefreshable(accountRow({ provider: "anthropic-oauth", status: "needs_reauth" }))).toBe(
      false,
    )
    expect(isRefreshable(accountRow({ provider: "anthropic-oauth", status: "disabled" }))).toBe(
      false,
    )
  })
})
