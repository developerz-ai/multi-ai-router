import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { UsageOutcome, VERSION } from "@multi-ai-router/core"
import { createDatabase, type DatabaseHandle } from "@multi-ai-router/db"
import { createApp } from "../../src/app"
import { createRuntime, type Runtime } from "../../src/composition"
import { type Env, parseEnv } from "../../src/config/env"
import { createLogger } from "../../src/logging/logger"
import type { RateLimitSignal } from "../../src/providers"
import type { VerifiedKey } from "../../src/services/dataplane"
import { JITTER_FRACTION } from "../../src/services/routing"
import { account, subscriptionAccount } from "../unit/dataplane/fixtures"

/**
 * The production wiring, exercised through `createRuntime` itself.
 *
 * A test that hand-wires a store and asserts on it proves the store; it does not prove the router.
 * `ROUTING_FAILURE_THRESHOLD`, `ROUTING_BASE_BACKOFF_MS`, and `ROUTING_MAX_BACKOFF_MS` were parsed
 * at boot, documented in the environment reference, and read by absolutely nothing — precisely the
 * failure a unit test cannot see, because the unit was always fine.
 *
 * Nothing here connects: `postgres.js` dials lazily and no query is issued, so the composition root
 * assembles against an address that does not answer. The timers only start in `runtime.start()`,
 * which is deliberately never called.
 */

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64")
const NOW = new Date("2026-01-01T12:00:00.000Z")

const base: Record<string, string> = {
  // Unreachable on purpose. If anything below ever opens a connection, this test hangs and says so.
  DATABASE_URL: "postgres://nobody:nobody@127.0.0.1:1/none",
  ADMIN_OIDC_ISSUER_URL: "https://sso.test",
  ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
  ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
  ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
  ENCRYPTION_KEY,
}

let handle: DatabaseHandle | null = null

afterEach(async () => {
  await handle?.close()
  handle = null
})

const logger = createLogger({ level: "error", write: () => undefined })

/** The composition root under the environment an operator would have set. */
function composed(overrides: Record<string, string>): { env: Env; runtime: Runtime } {
  const env = parseEnv({ ...base, ...overrides })
  handle = createDatabase({ url: env.databaseUrl })
  return {
    env,
    runtime: createRuntime({
      env,
      database: handle.db,
      sql: handle.sql,
      dbPoolStats: handle.poolStats,
      logger,
    }),
  }
}

function runtimeWith(overrides: Record<string, string>): Runtime {
  return composed(overrides).runtime
}

describe("the breaker's environment reaches the breaker", () => {
  test("ROUTING_FAILURE_THRESHOLD decides when an account trips", () => {
    const { health } = runtimeWith({ ROUTING_FAILURE_THRESHOLD: "5" })
    const fail = () => health.recordFailure("a", { kind: "server-error", message: "500" }, NOW)

    for (let index = 0; index < 4; index += 1) fail()
    expect(health.stateOf("a").breaker.status).toBe("active")

    fail()
    expect(health.stateOf("a").breaker.status).toBe("cooling_down")
  })

  test("ROUTING_BASE_BACKOFF_MS decides how long, jittered within its own fraction", () => {
    const { health } = runtimeWith({
      ROUTING_FAILURE_THRESHOLD: "1",
      ROUTING_BASE_BACKOFF_MS: "4000",
    })
    health.recordFailure("a", { kind: "server-error", message: "500" }, NOW)

    const waited = (health.stateOf("a").breaker.cooldownUntil?.getTime() ?? 0) - NOW.getTime()
    expect(waited).toBeGreaterThanOrEqual(4_000)
    expect(waited).toBeLessThanOrEqual(4_000 * (1 + JITTER_FRACTION))
  })

  test("ROUTING_MAX_BACKOFF_MS caps the doubling", () => {
    const { health } = runtimeWith({
      ROUTING_FAILURE_THRESHOLD: "1",
      ROUTING_BASE_BACKOFF_MS: "4000",
      ROUTING_MAX_BACKOFF_MS: "5000",
    })
    for (let index = 0; index < 6; index += 1) {
      health.recordFailure("a", { kind: "server-error", message: "500" }, NOW)
    }

    const waited = (health.stateOf("a").breaker.cooldownUntil?.getTime() ?? 0) - NOW.getTime()
    expect(waited).toBeLessThanOrEqual(5_000 * (1 + JITTER_FRACTION))
  })

  test("ROUTING_HUNG_MODEL_* decide what counts as a hang and how long the model is held", () => {
    const { health } = runtimeWith({
      ROUTING_FAILURE_THRESHOLD: "1",
      ROUTING_HUNG_MODEL_AFTER_MS: "5000",
      ROUTING_HUNG_MODEL_HOLD_MS: "10000",
      ROUTING_HUNG_MODEL_MAX_HOLD_MS: "15000",
    })
    const after = (ms: number) => new Date(NOW.getTime() + ms)
    const hang = (waitedMs: number, now: Date) =>
      health.modelUnanswered("a", "m", { waitedMs }, now, now)

    expect(hang(4_999, NOW)).toBeNull()
    expect(hang(5_000, NOW)?.heldUntil).toEqual(after(10_000))
    expect(hang(5_000, after(10_000))?.heldUntil).toEqual(after(25_000))
  })

  test("a probe of a hung model keeps its turn for as long as its attempt may last", () => {
    const probedFor = (buffered: number, streamed: number) => {
      const { health } = runtimeWith({
        ROUTING_FAILURE_THRESHOLD: "1",
        UPSTREAM_TIMEOUT_MS: String(buffered),
        UPSTREAM_STREAM_TIMEOUT_MS: String(streamed),
        UPSTREAM_FIRST_BYTE_TIMEOUT_MS: "60000",
        UPSTREAM_IDLE_TIMEOUT_MS: "20000",
      })
      health.modelUnanswered("a", "m", "deadline", NOW, NOW)
      const probeAt = new Date(NOW.getTime() + 120_000)
      health.admitHungModel("a", "m", probeAt)
      const claim = health.stateOf("a").hungModels?.get("m")?.probe
      return (claim?.until.getTime() ?? 0) - probeAt.getTime()
    }
    expect(probedFor(100_000, 700_000)).toBe(700_000)
    expect(probedFor(800_000, 700_000)).toBe(800_000)
  })

  test("ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS caps how far a refused key's re-test cadence grows", () => {
    const { health } = runtimeWith({
      ROUTING_AUTH_FAILURE_COOLDOWN_MS: "120000",
      ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS: "150000",
    })
    const refuse = (at: Date) =>
      health.recordFailure("a", { kind: "auth", message: "401" }, at, { authKind: "api-key" })

    refuse(NOW)
    const secondAt = health.stateOf("a").breaker.cooldownUntil ?? NOW
    refuse(secondAt)

    // The second step would be 240 s; the operator's cap holds it at 150 s, jittered upward only.
    const waited = (health.stateOf("a").breaker.cooldownUntil?.getTime() ?? 0) - secondAt.getTime()
    expect(waited).toBeGreaterThanOrEqual(150_000)
    expect(waited).toBeLessThanOrEqual(150_000 * (1 + JITTER_FRACTION))
  })

  test("keys refused in the same millisecond are not all re-tested in the same one", () => {
    // A provider-wide 401 knocks every key over at once; a flat cadence would re-test them as one
    // burst, forever.
    const { health } = runtimeWith({ ROUTING_AUTH_FAILURE_COOLDOWN_MS: "120000" })
    const resets = new Set<number>()
    for (let index = 0; index < 8; index += 1) {
      health.recordFailure(`key-${index}`, { kind: "auth", message: "401" }, NOW, {
        authKind: "api-key",
      })
      resets.add(health.stateOf(`key-${index}`).breaker.cooldownUntil?.getTime() ?? 0)
    }

    expect(resets.size).toBeGreaterThan(1)
  })

  test("accounts tripped in the same millisecond do not come back in the same one", () => {
    // The whole point of jitter, and it was never supplied: eight accounts knocked over together
    // used to return together and re-stampede whatever knocked them over.
    const { health } = runtimeWith({
      ROUTING_FAILURE_THRESHOLD: "1",
      ROUTING_BASE_BACKOFF_MS: "4000",
    })
    const resets = new Set<number>()
    for (let index = 0; index < 8; index += 1) {
      health.recordFailure(`acct-${index}`, { kind: "server-error", message: "500" }, NOW)
      resets.add(health.stateOf(`acct-${index}`).breaker.cooldownUntil?.getTime() ?? 0)
    }

    expect(resets.size).toBeGreaterThan(1)
  })
})

/**
 * Quota state has two halves and both hang off `createHealthStore`'s options. A hook that silently
 * goes unwired reads exactly like the bug this task fixed — readings observed, nothing persisted,
 * every gauge empty after a restart — and it typechecks, which is why it is asserted here rather
 * than only where the store is unit-tested.
 */
describe("an observed quota reading reaches the durable writer", () => {
  const reading = (utilization: number): RateLimitSignal => ({
    limited: false,
    resetSource: "provider-reported",
    windows: [],
    quotaWindows: [
      {
        window: "five_hour",
        utilization,
        utilizationSource: "threshold-triggered",
        resetsAt: new Date(NOW.getTime() + 3_600_000),
        resetSource: "provider-reported",
        lastCheckedAt: NOW,
      },
    ],
  })

  test("folding a named window queues it for the writer", () => {
    const { health, quotaWriter } = runtimeWith({})
    expect(quotaWriter.stats().pending).toBe(0)

    health.applyRateLimit("a", reading(0.9), NOW)

    // Queued, not written: nothing has touched the (deliberately unreachable) database, which is
    // the property that keeps this off the request path in the first place.
    expect(quotaWriter.stats()).toMatchObject({ pending: 1, written: 0 })
  })

  test("a reading with no named window queues nothing — every HTTP driver, every response", () => {
    const { health, quotaWriter } = runtimeWith({})
    health.applyRateLimit("a", { limited: true, resetSource: "unknown", windows: [] }, NOW)

    expect(quotaWriter.stats().pending).toBe(0)
  })

  test("Re-check now clears the Agent SDK's own buckets with the breaker marks", () => {
    // Without the wire, the operator dismisses a spent window and the next `rate_limit_event`
    // re-publishes it out of a bucket nobody cleared.
    const { health, sdkQuota } = runtimeWith({})
    sdkQuota.ingest("a", { status: "rejected", rateLimitType: "five_hour" }, NOW)
    expect(sdkQuota.snapshot("a", NOW)).not.toBeNull()

    health.reset("a")

    expect(sdkQuota.snapshot("a", NOW)).toBeNull()
  })
})

/**
 * The breaker's durable half, wired the same way and asserted here for the same reason: an
 * unwired hook reads exactly like the bug — the account is parked, routing knows, and the row the
 * console reads still says `active` an hour after the deploy that lost the verdict.
 */
const durableFacts = {
  lifecycleVersion: 0,
  healthRecoveryVersion: 0,
  authRecoveryVersion: 0,
  authMaterial: "fixture-encrypted-material",
  status: "active" as const,
}

describe("a standing block reaches the durable writer", () => {
  test("out of credits queues a status write", () => {
    const { health, statusWriter } = runtimeWith({})
    expect(statusWriter.stats().pending).toBe(0)

    health.recordFailure(
      "a",
      { kind: "credits-exhausted", message: "402" },
      NOW,
      undefined,
      health.captureAttempt("a", durableFacts),
    )

    // Queued, not written: nothing has touched the (deliberately unreachable) database.
    expect(statusWriter.stats()).toMatchObject({ pending: 1, written: 0 })
  })

  test("an oauth auth failure queues one too", () => {
    const { health, statusWriter } = runtimeWith({})
    health.recordFailure(
      "a",
      { kind: "auth", message: "401" },
      NOW,
      { authKind: "oauth" },
      health.captureAttempt("a", durableFacts),
    )

    expect(statusWriter.stats().pending).toBe(1)
  })

  test("a cooldown queues nothing — a clock ends it and no row should say otherwise", () => {
    const { health, statusWriter } = runtimeWith({ ROUTING_FAILURE_THRESHOLD: "1" })
    health.recordFailure("a", { kind: "server-error", message: "500" }, NOW)

    expect(health.stateOf("a").breaker.status).toBe("cooling_down")
    expect(statusWriter.stats().pending).toBe(0)
  })

  test("an api-key failure queues nothing — it is a cooldown, and never the operator's disabled", () => {
    // A provider's bad 401 can never become indistinguishable from the operator having switched
    // the account off: it is a `credential-rejected` cooldown, which no row stores.
    const { health, statusWriter } = runtimeWith({ ROUTING_AUTH_FAILURE_COOLDOWN_MS: "120000" })
    health.recordFailure("a", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })

    expect(health.stateOf("a").breaker.status).toBe("cooling_down")
    expect(health.stateOf("a").breaker.cooldownReason).toBe("credential-rejected")
    // The operator's number reaches the transition, not the module default — widened only by the
    // jitter every cooldown step carries.
    const waited = (health.stateOf("a").breaker.cooldownUntil?.getTime() ?? 0) - NOW.getTime()
    expect(waited).toBeGreaterThanOrEqual(120_000)
    expect(waited).toBeLessThanOrEqual(120_000 * (1 + JITTER_FRACTION))
    expect(statusWriter.stats().pending).toBe(0)
  })

  test("an explicit local health reset drops its queued verdict", () => {
    const { health, statusWriter } = runtimeWith({})
    health.recordFailure(
      "a",
      { kind: "credits-exhausted", message: "402" },
      NOW,
      undefined,
      health.captureAttempt("a", durableFacts),
    )
    expect(statusWriter.stats().pending).toBe(1)

    health.reset("a")

    expect(statusWriter.stats().pending).toBe(0)
  })
})

describe("the half-open gate is wired, per its own knob", () => {
  const recovered = new Date(NOW.getTime() + 60_000)

  const cooling = (overrides: Record<string, string> = {}): Runtime => {
    const runtime = runtimeWith({ ...overrides })
    runtime.health.recordFailure(
      "a",
      { kind: "rate-limited", resetsAt: new Date(NOW.getTime() + 60_000), message: "429" },
      NOW,
    )
    return runtime
  }

  test("one probe is admitted and the next is refused", () => {
    const { health } = cooling()

    expect(health.admitProbe("a", recovered).admitted).toBe(true)
    expect(health.admitProbe("a", recovered).admitted).toBe(false)
  })

  test("ROUTING_HALF_OPEN_HOLD_MS decides how long the hold lasts", () => {
    const { health } = cooling({ ROUTING_HALF_OPEN_HOLD_MS: "1234" })
    health.admitProbe("a", recovered)

    expect(health.stateOf("a").probeHeldUntil).toEqual(new Date(recovered.getTime() + 1_234))
  })
})

/**
 * `MAX_REQUEST_BODY_BYTES` reaching the reader is the whole feature: parsed at boot and wired
 * nowhere is exactly the failure the file above documents, and the reader's own 32 MiB default would
 * have hidden it — no test with a body under 32 MiB can tell a wired ceiling from an unwired one.
 *
 * The refusal happens before selection, so nothing here needs an account, a catalog, or a query.
 */
describe("the body ceiling reaches the reader", () => {
  const KEY: VerifiedKey = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "test",
    prefix: "mar_test",
    scope: { kind: "all" },
    rateLimitRequests: null,
    rateLimitWindowSeconds: null,
    expiresAt: null,
  }

  const dispatch = (runtime: Runtime, body: string): Promise<Response> =>
    runtime.dispatcher.dispatch({
      ingress: "anthropic",
      request: new Request("http://router.test/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
      key: KEY,
      requestId: "req-1",
    })

  const message = (padding: number): string =>
    JSON.stringify({
      model: "claude-opus-5",
      max_tokens: 16,
      messages: [{ role: "user", content: "x".repeat(padding) }],
    })

  test("a body over the operator's ceiling is a 413", async () => {
    const runtime = runtimeWith({ MAX_REQUEST_BODY_BYTES: "512" })

    const response = await dispatch(runtime, message(2_048)).catch((error: unknown) => error)

    expect(response).toMatchObject({ status: 413, code: "request_too_large" })
  })

  test("a body under it is not, and gets as far as needing an account", async () => {
    const runtime = runtimeWith({ MAX_REQUEST_BODY_BYTES: "4096" })

    const response = await dispatch(runtime, message(64)).catch((error: unknown) => error)

    // The catalog is empty because nothing loaded it, so selection is what refuses. The point is
    // that the read succeeded and the request got as far as selection at all.
    expect(response).toMatchObject({ code: "scope_violation" })
  })
})

describe("the composed runtime reaches the exposition", () => {
  /**
   * `ROUTER_REVISION` is parsed at boot and documented in the environment reference — the same
   * shape as the three routing knobs above, which were read by nothing at all until a composition
   * test looked. The label is the only place an operator can see which commit is serving, so a
   * wire that quietly went missing would look exactly like a build nobody stamped.
   *
   * Read back through `GET /metrics` rather than off `runtime.metrics`, because the registry
   * holding the right label proves nothing an operator can use: what they scrape is the route,
   * mounted from the composed runtime the way `main.ts` mounts it, and the two are separate
   * wires. Nothing else in this file boots the app, so the app is built here.
   */
  async function scrape(
    overrides: Record<string, string>,
    accounts: ReturnType<Runtime["catalog"]["accounts"]> = [],
  ): Promise<string> {
    const { env, runtime } = composed(overrides)
    // What a loaded catalog holds; there is no database here to load one from.
    spyOn(runtime.catalog, "accounts").mockReturnValue(accounts)
    const app = createApp({
      logger,
      probes: {
        database: () => Promise.resolve(true),
        accounts: () => Promise.resolve("ok"),
        claudeCli: () => Promise.resolve("platform_package"),
        shuttingDown: () => false,
      },
      metrics: { metrics: runtime.metrics, token: env.metricsToken },
    })

    const response = await app.request("/metrics")

    expect(response.status).toBe(200)
    return response.text()
  }

  test("ROUTER_REVISION reaches router_build_info", async () => {
    expect(await scrape({ ROUTER_REVISION: "0f1e2d3c" })).toContain(`revision="0f1e2d3c"`)
  })

  test("an unstamped build says `unknown` rather than nothing at all", async () => {
    expect(await scrape({})).toContain(`revision="unknown"`)
  })

  test("the version label is the constant every other surface reports", async () => {
    expect(await scrape({})).toContain(`router_build_info{version="${VERSION}",revision=`)
  })

  const usageZeros = [
    "router_usage_records_dropped_total 0",
    'router_usage_write_failures_total{disposition="retried"} 0',
    'router_usage_write_failures_total{disposition="discarded"} 0',
  ]
  const outcomeZeros = UsageOutcome.options.map(
    (outcome) => `router_request_outcomes_total{outcome="${outcome}"} 0`,
  )

  test("the first scrape has failure baselines but no runtime-only series", async () => {
    const lines = (await scrape({})).split("\n")

    for (const line of [
      ...usageZeros,
      ...outcomeZeros,
      'router_metric_series_dropped_total{metric="router_requests_total"} 0',
      'router_metric_series_dropped_total{metric="router_event_loop_delay_seconds"} 0',
      'claude_fast_fallback_total{reason="credential"} 0',
      'claude_fast_fallback_total{reason="model"} 0',
      'claude_fast_fallback_total{reason="profile"} 0',
      'router_task_runs_total{task="janitor_sweep",outcome="failed"} 0',
    ]) {
      expect(lines).toContain(line)
    }
    expect(
      lines.filter((line) => /^router_(requests|upstream_errors|failovers)_total\{/.test(line)),
    ).toEqual([])
    expect(
      lines.filter((line) => line.startsWith('router_task_runs_total{task="pool_roster_check"')),
    ).toEqual([])
    expect(lines).not.toContain(
      'router_metric_series_dropped_total{metric="router_metric_series_dropped_total"} 0',
    )
  })

  test("the first scrape has all usage loss baselines even at a ceiling of one", async () => {
    const lines = (await scrape({ METRICS_MAX_SERIES_PER_METRIC: "1" })).split("\n")

    for (const line of [...usageZeros, ...outcomeZeros]) expect(lines).toContain(line)
    expect(lines).toContain(
      'router_metric_series_dropped_total{metric="router_usage_write_failures_total"} 0',
    )
    expect(lines).toContain(
      'router_client_release_lookups_total{release="codex-cli",outcome="success"} 0',
    )
    expect(lines).toContain(
      'router_client_release_lookups_total{release="codex-cli",outcome="failed"} 0',
    )
  })

  // Two alarms rest on these, and a series that is missing never fires one: a wire that goes away
  // has to fail here, because nothing would say so in production.
  test("the Claude accounts this process does not own, and each account that needs a sign-in", async () => {
    const lines = (
      await scrape({}, [
        subscriptionAccount("claude-1", { snapshot: { status: "needs_reauth" } }),
        subscriptionAccount("claude-2"),
        account("api-key"),
      ])
    ).split("\n")

    // Nothing is owned before the runtime starts, and an API key needs no owner.
    expect(lines).toContain("router_claude_accounts_unowned 2")
    expect(lines.filter((line) => line.startsWith("router_account_needs_reauth{"))).toEqual([
      `router_account_needs_reauth{account_id="claude-1",provider="anthropic-oauth",account_label="claude-1"} 1`,
      `router_account_needs_reauth{account_id="claude-2",provider="anthropic-oauth",account_label="claude-2"} 0`,
      `router_account_needs_reauth{account_id="api-key",provider="anthropic-api",account_label="api-key"} 0`,
    ])
  })

  test("a scrape carries the token the operator set, and is refused without it", async () => {
    // `METRICS_TOKEN` is the route's own credential — neither plane's. The label is worthless if
    // the endpoint carrying it is unreachable, so the guard is asserted on the same wire.
    const { env, runtime } = composed({ METRICS_TOKEN: "scrape-me", ROUTER_REVISION: "0f1e2d3c" })
    const app = createApp({
      logger,
      probes: {
        database: () => Promise.resolve(true),
        accounts: () => Promise.resolve("ok"),
        claudeCli: () => Promise.resolve("platform_package"),
        shuttingDown: () => false,
      },
      metrics: { metrics: runtime.metrics, token: env.metricsToken },
    })

    const refused = await app.request("/metrics")
    expect(refused.status).toBe(401)
    // The sentence is unchanged; the router object rides beside it like every other refusal.
    expect(await refused.json()).toMatchObject({
      error: {
        type: "unauthorized",
        message: "This endpoint requires the metrics token",
        router: { wall: "request", scope: "request", retryable: false, attempts: 0 },
      },
    })

    const authorized = await app.request("/metrics", {
      headers: { authorization: "Bearer scrape-me" },
    })
    expect(authorized.status).toBe(200)
    expect(await authorized.text()).toContain(`revision="0f1e2d3c"`)
  })
})

test("the key-vending event streams the HTTP drain would wait for end before it", () => {
  const { vend, endEventStreams } = runtimeWith({})
  expect(vend.events.closed.aborted).toBe(false)
  endEventStreams()
  expect(vend.events.closed.aborted).toBe(true)
})

test("PROVIDERS_USAGE_TIMEOUT_MS bounds a key's usage read on a database that never answers", async () => {
  // Accepts and stays silent: what a statement timeout cannot end, because no statement ever starts.
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } })
  try {
    const { keyUsage } = runtimeWith({
      DATABASE_URL: `postgres://nobody:nobody@127.0.0.1:${silent.port}/none`,
      PROVIDERS_USAGE_TIMEOUT_MS: "50",
    })
    const asked = performance.now()
    expect(await keyUsage("11111111-1111-4111-8111-111111111111")).toBeNull()
    // Well inside the default second, so the setting is what ended it.
    expect(performance.now() - asked).toBeLessThan(900)
  } finally {
    silent.stop(true)
  }
})
