import type { ProviderPreferences } from "@multi-ai-router/core"
import type { z } from "zod"
import { DEFAULT_MAX_BODY_BYTES } from "../services/dataplane/body/read"
import { DEFAULT_UPSTREAM_TIMEOUT_MS } from "../services/dataplane/dispatcher-config"
import type { KeyRateAuthorityConfig } from "../services/dataplane/key-rate-authority"
import {
  DEFAULT_HUNG_MODEL_AFTER_MS,
  DEFAULT_HUNG_MODEL_HOLD_MS,
  DEFAULT_HUNG_MODEL_MAX_HOLD_MS,
} from "../services/routing"
import type { DataPlaneConfig, FailoverConfig, TranslationConfig } from "./env-routing-types"
import type { ParsedEnv } from "./env-schema"
import { type OpenRouterPriceCeiling, readOpenRouterEnv } from "./openrouter-env"
import { readVendEnv, type VendConfig } from "./vend"

function readKeyRateAuthority(
  raw: ParsedEnv,
  ctx: z.RefinementCtx,
): KeyRateAuthorityConfig | undefined {
  const {
    KEY_RATE_AUTHORITY_URL: endpoint,
    KEY_RATE_AUTHORITY_TOKEN: token,
    KEY_RATE_AUTHORITY_TIMEOUT_MS: timeoutMs,
  } = raw
  const requiresAuthority = raw.CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT === "exclusive-reattach"
  if (
    !requiresAuthority &&
    endpoint === undefined &&
    token === undefined &&
    timeoutMs === undefined
  )
    return undefined
  if (endpoint === undefined || token === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["KEY_RATE_AUTHORITY_URL"],
      message: requiresAuthority
        ? "exclusive-reattach requires KEY_RATE_AUTHORITY_URL and KEY_RATE_AUTHORITY_TOKEN"
        : "URL and KEY_RATE_AUTHORITY_TOKEN must be configured together",
    })
    return undefined
  }
  const url = new URL(endpoint)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["KEY_RATE_AUTHORITY_URL"],
      message:
        "must be a private HTTPS origin or an isolated 127.0.0.1 HTTP origin, without credentials, path, query or fragment",
    })
    return undefined
  }
  return {
    url: url.origin,
    token,
    timeoutMs: timeoutMs ?? 50,
    rightsLeaseMs: raw.KEY_RATE_RIGHTS_LEASE_MS ?? 2000,
    rightsRefreshMs: raw.KEY_RATE_RIGHTS_REFRESH_MS ?? 100,
  }
}

/** The request path's caches, writer, failover and translation knobs — split from `env-reader.ts`. */
export function readRoutingEnv(
  raw: ParsedEnv,
  ctx: z.RefinementCtx,
): {
  readonly dataPlane: DataPlaneConfig
  readonly failover: FailoverConfig
  readonly translation: TranslationConfig
  /** Key vending rides with the data plane's other knobs (`config/vend.ts`). */
  readonly vend: VendConfig
  readonly openRouterPriceCeiling: OpenRouterPriceCeiling | null
  /** `OPENROUTER_PRICE_REFRESH_HOURS`: the price list's cadence. */
  readonly openRouterPriceRefreshHours: number
  /** `SUBSCRIPTION_ONLY_MODELS`; empty is no rule. */
  readonly subscriptionOnlyModels: readonly string[]
  readonly readsOpenRouterPrices: boolean
  readonly openRouterPriceSort: {
    readonly accountIds: readonly string[]
    readonly preferences: ProviderPreferences
  }
} {
  const authority = readKeyRateAuthority(raw, ctx)
  return {
    ...readVendEnv(raw),
    ...readOpenRouterEnv(raw),
    // Defaults mirror the layer constants they override, so an unset variable
    // and a variable set to the default behave identically.
    dataPlane: {
      catalogRefreshSeconds: raw.CATALOG_REFRESH_SECONDS ?? 30,
      keyCacheMax: raw.KEY_CACHE_MAX ?? 4_096,
      ...(authority === undefined ? {} : { keyRateAuthority: authority }),
      keyCacheTtlSeconds: raw.KEY_CACHE_TTL_SECONDS ?? 60,
      keyCacheNegativeTtlSeconds: raw.KEY_CACHE_NEGATIVE_TTL_SECONDS ?? 5,
      sessionCacheMax: raw.SESSION_CACHE_MAX ?? 4_096,
      sessionCacheTtlSeconds: raw.SESSION_CACHE_TTL_SECONDS ?? 300,
      sessionCacheNegativeTtlSeconds: raw.SESSION_CACHE_NEGATIVE_TTL_SECONDS ?? 30,
      usageQueueMax: raw.USAGE_QUEUE_MAX ?? 10_000,
      usageBatchSize: raw.USAGE_BATCH_SIZE ?? 200,
      usageFlushIntervalMs: raw.USAGE_FLUSH_INTERVAL_MS ?? 1_000,
      usageLogReportIntervalMs: raw.USAGE_LOG_REPORT_INTERVAL_MS ?? 60_000,
      quotaWriteIntervalMs: raw.QUOTA_WRITE_INTERVAL_MS ?? 5_000,
      accountStatusWriteIntervalMs: raw.ACCOUNT_STATUS_WRITE_INTERVAL_MS ?? 1_000,
      maxRequestBodyBytes: raw.MAX_REQUEST_BODY_BYTES ?? DEFAULT_MAX_BODY_BYTES,
      maximumJsonDepth: raw.MAX_REQUEST_JSON_DEPTH ?? 256,
    },
    failover: {
      maxAttempts: raw.ROUTING_MAX_ATTEMPTS,
      overloadRetries: raw.ROUTING_OVERLOAD_RETRIES ?? 2,
      overloadRetryBaseMs: raw.ROUTING_OVERLOAD_RETRY_BASE_MS ?? 1_000,
      connectionRetries: raw.ROUTING_CONNECTION_RETRIES ?? 1,
      connectionRetryMs: raw.ROUTING_CONNECTION_RETRY_MS ?? 250,
      gatewayRetryWithinMs: raw.ROUTING_GATEWAY_RETRY_WITHIN_MS ?? 3_000,
      modelThrottleWaitMs: raw.ROUTING_MODEL_THROTTLE_WAIT_MS ?? 30_000,
      modelThrottleSuccessesPerStep: raw.ROUTING_MODEL_THROTTLE_SUCCESSES_PER_STEP ?? 3,
      hungModelAfterMs: raw.ROUTING_HUNG_MODEL_AFTER_MS ?? DEFAULT_HUNG_MODEL_AFTER_MS,
      hungModelHoldMs: raw.ROUTING_HUNG_MODEL_HOLD_MS ?? DEFAULT_HUNG_MODEL_HOLD_MS,
      hungModelMaxHoldMs: raw.ROUTING_HUNG_MODEL_MAX_HOLD_MS ?? DEFAULT_HUNG_MODEL_MAX_HOLD_MS,
      failureThreshold: raw.ROUTING_FAILURE_THRESHOLD ?? 3,
      baseBackoffMs: raw.ROUTING_BASE_BACKOFF_MS ?? 1_000,
      maxBackoffMs: raw.ROUTING_MAX_BACKOFF_MS ?? 300_000,
      authFailureCooldownMs: raw.ROUTING_AUTH_FAILURE_COOLDOWN_MS ?? 900_000,
      authFailureMaxCooldownMs: raw.ROUTING_AUTH_FAILURE_MAX_COOLDOWN_MS ?? 14_400_000,
      halfOpenHoldMs: raw.ROUTING_HALF_OPEN_HOLD_MS ?? 30_000,
      unknownResetRetryAfterSeconds: raw.ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS ?? 30,
      upstreamTimeoutMs: raw.UPSTREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
      upstreamErrorMaxBytes: raw.UPSTREAM_ERROR_MAX_BYTES ?? 65_536,
      responseObservationMaxBytes: raw.UPSTREAM_RESPONSE_OBSERVATION_MAX_BYTES ?? 65_536,
      boundAccountCoolingDown: raw.ROUTING_BOUND_ACCOUNT_COOLING_DOWN ?? "fail",
    },
    translation: {
      defaultMaxTokens: raw.TRANSLATE_DEFAULT_MAX_TOKENS ?? 4_096,
      maximumPendingBytes: raw.MAX_TRANSLATION_PENDING_BYTES ?? 1_048_576,
      thinkingDefaultModels: raw.OPENAI_CHAT_THINKING_DEFAULT_MODELS ?? [],
      maxSseFrameBytes: raw.MAX_TRANSLATION_SSE_FRAME_BYTES ?? 16_777_216,
      dropLogWindowSeconds: raw.TRANSLATION_DROP_LOG_WINDOW_SECONDS ?? 3_600,
      reuseMaxBytes: raw.TRANSLATION_REUSE_MAX_BYTES ?? 67_108_864,
      reuseIdleSeconds: raw.TRANSLATION_REUSE_IDLE_SECONDS ?? 600,
    },
    openRouterPriceSort: {
      accountIds: raw.OPENROUTER_PRICE_SORT_ACCOUNTS ?? [],
      preferences: {
        sort: "price",
        quantizations: ["fp8", "bf16"],
        allow_fallbacks: true,
      },
    },
  }
}
