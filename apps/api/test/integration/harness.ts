import type { ApiKeyRow } from "@multi-ai-router/db"
import { Hono } from "hono"
import { consoleAccountsUrl } from "../../src/errors/reconnect"
import { createLogger, type Logger } from "../../src/logging/logger"
import { errorHandler, notFoundHandler } from "../../src/middleware/errorHandler"
import { requestLogger } from "../../src/middleware/logger"
import { requestId } from "../../src/middleware/requestId"
import { createMetrics } from "../../src/observability"
import type { SdkInvoker, SdkQuotaStore, SessionStore } from "../../src/providers"
import { metricsRoutes } from "../../src/routes/metrics"
import { type DataPlaneRoutesDeps, dataPlaneRoutes } from "../../src/routes/v1"
import { lookupRates, type RateLookup } from "../../src/services/cost"
import type { ReasoningSealer } from "../../src/services/crypto/reasoning-seal"
import {
  createDispatcher,
  createHealthStore,
  createRouterKeyVerifier,
  type HealthStoreOptions,
  type RoutableAccount,
  repositoryCandidateLoader,
} from "../../src/services/dataplane"
import {
  type BillingRules,
  billingRuleFor,
  type OpenRouterPriceList,
} from "../../src/services/dataplane/billing-rule"
import type { PriceCeilingOptions } from "../../src/services/dataplane/price-ceiling"
import type { TranslationMemoryOptions } from "../../src/services/dataplane/translation-memory"
import type { StreamDeadlines } from "../../src/services/dataplane/upstream-deadline"
import type { PoolSnapshot, SelectionOptions } from "../../src/services/routing"
import type { AppEnv } from "../../src/types"
import {
  account,
  apiKeyRow,
  catalog,
  cipher,
  clock,
  keyRepository,
  mockUpstream,
  newRouterKey,
  usageSink,
} from "../unit/dataplane/fixtures"

/**
 * The shared data-plane integration harness: real Hono, real middleware, real routing, **mocked
 * upstreams**. Nothing here touches a network or a database — `fetch` and the key repository are
 * injected, which is exactly why they are dependencies.
 *
 * Lifted out of `dataplane.test.ts` so every integration suite exercising the data plane (that file,
 * and `translate.test.ts`) shares one wiring rather than each hand-rolling its own approximation of
 * the composition root.
 */

export const KEY = newRouterKey()
export const CRYPTOR = cipher()

export interface HarnessOptions {
  readonly accounts?: readonly RoutableAccount[]
  readonly pools?: readonly PoolSnapshot[]
  readonly scope?: "all" | "pools" | "accounts"
  readonly poolIds?: readonly string[]
  readonly accountIds?: readonly string[]
  /** An entry may return a promise, to hold one upstream call in flight while the test drives on. */
  readonly responses: readonly (() => Response | Promise<Response>)[]
  readonly maxAttempts?: number
  /** A streamed attempt's clocks, as the composition root passes them from `env.upstreamStream`. */
  readonly upstreamStream?: StreamDeadlines
  /** Breaker and half-open-gate tuning, as the composition root passes it from `env.failover`. */
  readonly health?: HealthStoreOptions
  /** Overrides the default `sticky` policy, for a suite that needs a deterministic chain order. */
  readonly selection?: SelectionOptions
  /** Extra failover knobs (overload retries, model-throttle wait); `maxAttempts` stays its own option. */
  readonly failover?: {
    readonly overloadRetries?: number
    readonly overloadRetryBaseMs?: number
    readonly connectionRetries?: number
    readonly connectionRetryMs?: number
    readonly gatewayRetryWithinMs?: number
    readonly modelThrottleWaitMs?: number
  }
  /** `CLAUDE_SDK_QUEUE_WAIT_MS`. Omitted, the shared Claude concurrency gate queues without a bound. */
  readonly claudeQueueWaitMs?: number
  /**
   * The Claude subscription transport, stubbed at the `SdkInvoker` boundary. Omitted means this
   * router serves no subscription account — no `claude` CLI is ever spawned either way.
   */
  readonly invokeSdk?: SdkInvoker
  /**
   * Session -> Account bindings. Omitted means every subscription turn starts a fresh SDK session,
   * which is what a deployment with no store does.
   */
  readonly sessions?: SessionStore
  /**
   * Where an SDK-backed account's `rate_limit_event` folds into quota state. Omitted, a subscription
   * attempt's rate-limit reading is never captured — the same as a deployment that never wires one.
   */
  readonly sdkQuota?: SdkQuotaStore
  /**
   * The operator's price overrides, as the composition root passes them: `PriceBook.lookup`.
   * Omitted, every attempt prices off the table shipped in the image.
   */
  readonly prices?: RateLookup
  /** The body ceiling, as the composition root passes `env.dataPlane.maxRequestBodyBytes`. */
  readonly maxBodyBytes?: number
  readonly upstreamErrorMaxBytes?: number
  /**
   * The warm model catalog behind `GET /v1/catalog`. Omitted means this router was built without
   * one — the route still exists and answers an empty list, the same as a deployment whose hourly
   * sweep has not run yet.
   */
  readonly models?: DataPlaneRoutesDeps["models"]
  /** What a key used today, for `GET /v1/providers`. Omitted, the listing says `usage: null`. */
  readonly keyUsage?: DataPlaneRoutesDeps["keyUsage"]
  /** Rows beside {@link KEY}'s own, for a suite that asks with more than one key. */
  readonly otherKeys?: readonly ApiKeyRow[]
  /**
   * Where the router's own lines go. Omitted, nothing is written — a suite asserting a log line
   * passes a logger that captures instead.
   */
  readonly logger?: Logger
  /** What an inference request's idle clock is restored to; only a real `Bun.serve` reads it. */
  readonly serverIdleTimeoutSeconds?: number
  /** `PUBLIC_URL`, as `app.ts` turns it into the console link a reconnect sentence names. */
  readonly publicUrl?: string | null
  /** The per-key `OPENROUTER_MAX_PRICE_*` ceiling, as composition maps it. */
  readonly priceCeiling?: PriceCeilingOptions
  /** OpenRouter's warm price list, for the billing rule. Omitted: no price is known. */
  readonly openRouterPrices?: OpenRouterPriceList
  /** `SUBSCRIPTION_ONLY_MODELS`, as composition builds its matcher. */
  readonly subscriptionOnly?: BillingRules["subscriptionOnly"]
  /** `TRANSLATION_REUSE_*`. Omitted, every turn is translated whole. */
  readonly translationReuse?: TranslationMemoryOptions
  /** Omitted, no reasoning is sealed. Production always has one. */
  readonly reasoningSealer?: ReasoningSealer
}

/**
 * The production clocks, as the composition root always passes them, with a short wall hold: a
 * stream whose first event a test has not released yet is committed after it, as in prod after
 * `UPSTREAM_STREAM_WALL_HOLD_MS` (`success-wall.ts`), without spending the test's own timeout.
 */
export const HARNESS_STREAM_DEADLINES: StreamDeadlines = {
  firstByteMs: 300_000,
  idleMs: 55_000,
  totalMs: 3_600_000,
  wallHoldMs: 20,
  wallPreambleMaxBytes: 2_097_152,
}

export function harness(options: HarnessOptions) {
  const accounts = options.accounts ?? [account("acct-1", { apiKey: "sk-one", cipher: CRYPTOR })]
  const upstream = mockUpstream(options.responses)
  const billingRules: BillingRules = {
    priceCeiling: options.priceCeiling,
    subscriptionOnly: options.subscriptionOnly,
    prices: options.openRouterPrices,
  }
  const usage = usageSink()
  // Jitter off by default: a test that cannot pin the backoff cannot assert it.
  const health = createHealthStore({ jitter: () => 0, ...options.health })
  const testClock = clock()
  const metrics = createMetrics({ now: testClock.now })
  const store = catalog(accounts, options.pools ?? [])
  // Same shape the composition root wires: the usage sink records for the test's own assertions,
  // and metrics observes off the same call — here synchronously, since this harness has no
  // background drain to feed it from.
  const usageWithMetrics = {
    record: (record: (typeof usage.rows)[number]) => {
      usage.record(record)
      metrics.observeUsage(record)
    },
  }

  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader(
      keyRepository(
        [apiKeyRow(KEY, CRYPTOR, { scope: options.scope ?? "all" }), ...(options.otherKeys ?? [])],
        { poolIds: options.poolIds ?? [], accountIds: options.accountIds ?? [] },
      ),
    ),
    cipher: CRYPTOR,
    now: testClock.now,
  })

  const logger = options.logger ?? createLogger({ level: "error", write: () => undefined })
  const app = new Hono<AppEnv>()
  app.use("*", requestId())
  app.use("*", requestLogger(logger))
  app.onError(errorHandler(logger, consoleAccountsUrl(options.publicUrl ?? null)))
  app.notFound(notFoundHandler())
  app.route(
    "/",
    dataPlaneRoutes({
      verifier,
      catalog: store,
      health,
      now: testClock.now,
      serverIdleTimeoutSeconds: options.serverIdleTimeoutSeconds ?? 60,
      ...(options.keyUsage === undefined ? {} : { keyUsage: options.keyUsage }),
      billingRule: (key) => billingRuleFor(billingRules, key),
      // As `main.ts` wires it: a request refused before dispatch still counts.
      onUndispatched: (sample) => metrics.observeRequest(sample),
      ...(options.models === undefined
        ? {}
        : {
            models: options.models,
            // The same book the attempt is priced against, so a catalog price and a usage row
            // can never disagree about what a model costs.
            prices: (provider, model) => (options.prices ?? lookupRates)(provider, model) ?? null,
          }),
      dispatcher: createDispatcher({
        catalog: store,
        health,
        cipher: CRYPTOR,
        usage: usageWithMetrics,
        fetch: upstream.fetch,
        ...(options.invokeSdk === undefined ? {} : { invokeSdk: options.invokeSdk }),
        billingRules,
        ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
        ...(options.sdkQuota === undefined ? {} : { quota: options.sdkQuota }),
        ...(options.prices === undefined ? {} : { prices: options.prices }),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
        ...(options.reasoningSealer === undefined
          ? {}
          : { reasoningSealer: options.reasoningSealer }),
        clock: testClock,
        onRequest: (sample) => metrics.observeRequest(sample),
        options: {
          ...(options.upstreamErrorMaxBytes === undefined
            ? {}
            : { upstreamErrorMaxBytes: options.upstreamErrorMaxBytes }),
          ...(options.claudeQueueWaitMs === undefined
            ? {}
            : { claudeQueueWaitMs: options.claudeQueueWaitMs }),
          failover: { maxAttempts: options.maxAttempts ?? 3, ...options.failover },
          upstreamStream: options.upstreamStream ?? HARNESS_STREAM_DEADLINES,
          ...(options.selection === undefined ? {} : { selection: options.selection }),
          ...(options.translationReuse === undefined
            ? {}
            : { translation: { reuse: options.translationReuse } }),
          ...(options.maxBodyBytes === undefined
            ? {}
            : { body: { maxBytes: options.maxBodyBytes } }),
        },
      }),
    }),
  )
  app.route("/", metricsRoutes({ metrics, token: null }))

  return { app, upstream, usage, health, clock: testClock, metrics, catalog: store }
}

export const MESSAGE = JSON.stringify({
  model: "claude-opus-5",
  max_tokens: 64,
  messages: [{ role: "user", content: "hello" }],
})

/**
 * The same turn asked as a stream. A streaming client is committed at the upstream's headers; a
 * non-streaming one has the front of a `2xx` read for a wall first (`success-wall.ts`), so a test
 * of the stream relay asks as a streaming client does.
 */
export const STREAMED_MESSAGE = JSON.stringify({ ...JSON.parse(MESSAGE), stream: true })

export function post(body = MESSAGE, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  }
}

export function bearer(key = KEY): Record<string, string> {
  return { authorization: `Bearer ${key}` }
}

export async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}
