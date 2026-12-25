import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import { createWarmBackgroundStartGuard } from "../../src/composition/background-admission"
import { createSdkConcurrency, createSdkInvoker } from "../../src/providers"
import { createModelCatalogRefreshTask } from "../../src/scheduler"
import { createTestNowService } from "../../src/services/accounts/test-now"
import {
  createModelCatalogStore,
  createModelDiscovery,
  refreshAccountCatalog,
} from "../../src/services/models"
import type { AccountSnapshot, PoolSnapshot } from "../../src/services/routing"
import { toUsageRecordRow } from "../../src/services/usage/record"
import { accountRow } from "../support/account-row"
import { catalogTable } from "../support/catalog-table"
import { modelDiscoveryStore } from "../support/model-discovery-store"
import { silentLogger } from "../support/silent-logger"
import { sdkQueryStream, sdkTurn } from "../unit/claude-sdk/fixtures"
import { jsonResponse, NOW, subscriptionAccount } from "../unit/dataplane/fixtures"
import { bearer, harness, post, settle } from "./harness"

/**
 * A model released after this image, from its first trace to `GET /v1/models`: the real sweep, the
 * real "Test now" behind the real start guard, the real warm store and the real routes. Only the
 * two upstreams are made up: a gateway's HTTP listing, and what each subscription answers. No
 * `claude` is spawned, and the model ids name nothing that exists.
 */

const NEW = "claude-sonnet-5-7"
const HOUR = 3_600_000
const TEXT = [
  { type: "text", text: "" },
  { type: "text_delta", text: "hi" },
] as const
const NO_SUCH_MODEL =
  "There's an issue with the selected model (x). It may not exist or you may not have access to it. Run /model to pick a different model."

const gateway = accountRow({
  id: "gateway",
  provider: "openrouter",
  billing: "metered",
  authMaterial: "sealed",
  supportedModels: ["anthropic/claude-sonnet-5.6"],
})
const listed = (...versions: string[]) => ({
  data: ["claude-sonnet-5.6", ...versions].map((id) => ({ id: `anthropic/${id}` })),
})

const pool = (accountId: string): PoolSnapshot => ({
  id: `pool-${accountId}`,
  name: accountId,
  policy: "sticky",
  kind: "inference",
  members: [{ accountId }],
})

function rig(options: {
  /** The subscriptions that serve the new model; the others refuse it by name. */
  readonly serving: readonly string[]
  /** A live fact of an account that keeps it from being asked. */
  readonly live?: Readonly<Record<string, Partial<AccountSnapshot>>>
  /** What the gateway lists beside the models this image knows. */
  readonly released?: readonly string[]
}) {
  const rows = ["sub-a", "sub-b"].map((id) =>
    accountRow({ id, label: id, provider: "anthropic-oauth", configDir: `/data/accounts/${id}` }),
  )
  const routable = rows.map((row) => subscriptionAccount(row.id))
  const byId = (id: string) => rows.find((row) => row.id === id)
  const store = modelDiscoveryStore()
  const probed: string[] = []
  const triggers: unknown[] = []
  let at = NOW
  const now = () => at

  const testNow = createTestNowService({
    accounts: { findById: async (id) => byId(id) },
    cipher: { decrypt: () => "unused" },
    audit: {
      record: async ({ detail }) => {
        triggers.push(detail?.trigger)
      },
    },
    cooldownSeconds: 120,
    timeoutMs: 1_000,
    now,
    fetch: async () => {
      throw new Error("a subscription is never fetched")
    },
    createBackgroundStartGuard: (expected, signal) =>
      createWarmBackgroundStartGuard(
        {
          accounts: { readEligibleBackgroundAccount: async (id) => byId(id) },
          catalog: { accounts: () => routable },
          access: {
            currentSnapshot: (id) => {
              const held = routable.find((account) => account.id === id)?.snapshot
              return held === undefined ? undefined : { ...held, ...options.live?.[id] }
            },
          },
          now,
          quotaSpentThreshold: 0.95,
        },
        expected,
        signal,
      ),
    sdkProbe: {
      run: async ({ accountId, model, beforeBackgroundUpstreamStart }) => {
        await beforeBackgroundUpstreamStart?.()
        probed.push(`${accountId} ${model}`)
        return options.serving.includes(accountId)
          ? { ok: true, message: "pong", rateLimitInfos: [] }
          : { ok: false, message: "no", failureKind: "model-unsupported", rateLimitInfos: [] }
      },
    },
  })

  const refreshDeps = {
    catalog: store.catalog,
    cipher: { decrypt: () => "unused" },
    timeoutMs: 1_000,
    fetch: async () => jsonResponse(200, listed(...(options.released ?? ["claude-sonnet-5.7"]))),
    // No live handshake: the shipped table stands in, as on a replica whose CLI cannot be asked.
    subscription: {
      lister: { list: async () => null },
      timeoutMs: 1_000,
      logger: silentLogger(),
    },
  }
  const warm = () =>
    createModelCatalogStore({
      ...catalogTable(async () => store.rows()),
      refreshIntervalMs: 60_000,
    })
  let models = warm()

  const task = createModelCatalogRefreshTask({
    accounts: { list: async (): Promise<AccountRow[]> => [...rows, gateway] },
    catalog: {
      lastRefreshedAt: async () => [],
      lastAttemptedAt: async () => [],
      recordAttempt: async () => undefined,
      clearAttempt: async () => undefined,
    },
    refresh: (account, refreshedAt) => refreshAccountCatalog(refreshDeps, account, refreshedAt),
    discover: createModelDiscovery(
      {
        catalog: store.catalog,
        tries: store.tries,
        ask: async (account, model) => {
          const result = await testNow.test(account.id, {
            model,
            confirmed: true,
            backgroundExpectedAccount: account,
            backgroundTrigger: "model_discovery",
          })
          return result.ok ? result.value : { tested: false }
        },
        onChanged: () => models.refreshAfterMutation(),
        now,
      },
      {
        triesPerDay: 100,
        triesPerTick: 5,
        retryFirstMs: 24 * HOUR,
        retryMaxMs: 720 * HOUR,
        trafficWindowMs: 3 * HOUR,
      },
    ),
    intervalMs: HOUR,
    batchSize: 25,
    startupDelayMs: 0,
  })

  const router = (scope: "sub-a" | "sub-b") =>
    harness({
      accounts: routable,
      pools: [pool("sub-a"), pool("sub-b")],
      scope: "pools",
      poolIds: [`pool-${scope}`],
      models,
      responses: [],
      // The turn a client's own request takes, through the real invoker.
      invokeSdk: (invocation) =>
        createSdkInvoker({
          concurrency: createSdkConcurrency({ global: 2, perAccount: 2 }),
          resolveCli: () => ({
            ok: true,
            source: "env_override",
            path: "/offline/claude",
            bytes: 1,
          }),
          runQuery: () =>
            options.serving.includes(invocation.accountId)
              ? sdkQueryStream({
                  turns: [sdkTurn({ blocks: [TEXT] })],
                  result: { usage: { input_tokens: 7, output_tokens: 3 } },
                })
              : (async function* () {
                  yield {
                    type: "result",
                    subtype: "success",
                    is_error: true,
                    result: NO_SUCH_MODEL,
                  }
                })(),
        })(invocation),
    })

  return {
    store,
    probed,
    triggers,
    operatorTests: (id: string) =>
      testNow.test(id, { model: "claude-sonnet-5-6", confirmed: true }),
    restart: async () => {
      models = warm()
      await models.refresh()
    },
    hourLater: () => {
      at = new Date(at.getTime() + HOUR)
    },
    sweep: () =>
      task.run({ now: at, signal: new AbortController().signal, logger: silentLogger() }),
    /** Whether a key that reaches only this account is offered the new model. */
    offered: async (scope: "sub-a" | "sub-b") => {
      const res = await router(scope).app.request("/v1/models", { headers: bearer() })
      const body = (await res.json()) as { data: { id: string }[] }
      expect(body.data.map((row) => row.id)).toContain("claude-sonnet-5-6")
      return body.data.some((row) => row.id === NEW)
    },
    /** A client asks this account for the new model; its usage row is what discovery reads. */
    clientAsks: async (scope: "sub-a" | "sub-b") => {
      const { app, usage } = router(scope)
      const messages = [{ role: "user", content: "hi" }]
      const res = await app.request(
        "/v1/messages",
        post(JSON.stringify({ model: NEW, max_tokens: 8, messages }), bearer()),
      )
      await res.text()
      await settle()
      const row = usage.rows.map(toUsageRecordRow).at(-1)
      if (row?.accountId == null || row.upstreamModel == null) throw new Error("no usage row")
      if (row.outcome === "success" && (row.tokensOut ?? 0) > 0)
        store.clientAnswered(row.accountId, row.upstreamModel, at)
      if (row.errorClass === "model_unsupported")
        store.clientRefused(row.accountId, row.upstreamModel, at)
      return { status: res.status, errorClass: row.errorClass }
    },
  }
}

describe("a model released after this image", () => {
  test("another account's listing names it: listed for the account that answers, for no other", async () => {
    const r = rig({ serving: ["sub-a"] })
    await r.restart()
    expect(await r.offered("sub-a")).toBe(false)

    expect(await r.sweep()).toMatchObject({ outcome: "success" })
    expect(r.probed.toSorted()).toEqual([`sub-a ${NEW}`, `sub-b ${NEW}`])
    expect(r.triggers).toEqual(["model_discovery", "model_discovery"])
    expect(await r.offered("sub-a")).toBe(true)
    expect(await r.offered("sub-b")).toBe(false)

    // A restart reads it back, a later sweep keeps it, and neither account is asked again.
    r.hourLater()
    await r.sweep()
    await r.restart()
    expect(await r.offered("sub-a")).toBe(true)
    expect(await r.offered("sub-b")).toBe(false)
    expect(r.probed).toHaveLength(2)
  })

  test("a client already used it: listed for that account, with no request of the router's own", async () => {
    const r = rig({ serving: ["sub-b"] })
    expect(await r.clientAsks("sub-b")).toEqual({ status: 200, errorClass: null })
    await r.sweep()

    expect(await r.offered("sub-b")).toBe(true)
    expect(r.probed).toEqual([`sub-a ${NEW}`])
  })

  test("the provider refuses it by name to a client: off the listing on the next sweep", async () => {
    const serving = ["sub-a"]
    const r = rig({ serving })
    await r.sweep()
    expect(await r.offered("sub-a")).toBe(true)

    serving.length = 0
    r.hourLater()
    expect(await r.clientAsks("sub-a")).toMatchObject({ errorClass: "model_unsupported" })
    r.hourLater()
    await r.sweep()
    expect(await r.offered("sub-a")).toBe(false)
  })

  test("several at once are all asked for in one sweep: a try is not an operator's press", async () => {
    const r = rig({
      serving: ["sub-a", "sub-b"],
      released: ["claude-sonnet-5.7", "claude-opus-5.7"],
    })
    await r.sweep()
    expect(r.probed.toSorted()).toEqual([
      "sub-a claude-opus-5-7",
      `sub-a ${NEW}`,
      "sub-b claude-opus-5-7",
      `sub-b ${NEW}`,
    ])
  })

  test("a press seconds before the sweep holds the account's tries back, and counts none", async () => {
    const r = rig({
      serving: ["sub-a", "sub-b"],
      released: ["claude-sonnet-5.7", "claude-opus-5.7"],
    })
    await r.operatorTests("sub-a")
    r.probed.length = 0
    await r.sweep()
    expect(r.probed.toSorted()).toEqual(["sub-b claude-opus-5-7", `sub-b ${NEW}`])
    for (const model of [NEW, "claude-opus-5-7"])
      expect(r.store.tried("sub-a", model)).toMatchObject({ tries: 0, triedAt: null })

    r.hourLater()
    await r.sweep()
    expect(r.store.answered("sub-a").toSorted()).toEqual(["claude-opus-5-7", NEW])
  })

  test.each<[why: string, live: Partial<AccountSnapshot>]>([
    ["spent", { status: "exhausted" }],
    ["cooling down", { status: "cooling_down" }],
    ["signed out", { status: "needs_reauth" }],
    [
      "at its window's end",
      {
        quotaWindows: [
          {
            window: "five_hour",
            utilization: 1,
            utilizationSource: "continuous",
            resetSource: "unknown",
            lastCheckedAt: NOW,
          },
        ],
      },
    ],
  ])("an account that is %s is not asked, and keeps its turn", async (_why, live) => {
    const r = rig({ serving: ["sub-a", "sub-b"], live: { "sub-a": live } })
    await r.sweep()
    expect(r.probed).toEqual([`sub-b ${NEW}`])
    expect(r.store.tried("sub-a", NEW)).toMatchObject({ tries: 0, triedAt: null })
  })
})
