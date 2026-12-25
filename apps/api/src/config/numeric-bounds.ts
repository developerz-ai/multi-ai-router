import type { z } from "zod"
import { DEFAULT_SCHEDULER_JITTER_FRACTION } from "./env-defaults"

/** Bun/Node timers overflow to a near-immediate callback beyond this delay. */
export const MAX_TIMER_MS = 2_147_483_647
/** Non-timer lifetimes allow up to 68 years, with exact millisecond/Date arithmetic. */
export const MAX_DURATION_MS = MAX_TIMER_MS * 1_000

/**
 * Durations only compared with, or added to, a clock reading. Every other duration is bounded as a
 * timer, so a new setting is safe before anyone has traced where it ends up: list it here only once
 * no `setTimeout` can receive it.
 */
export const CLOCK_ONLY_DURATIONS: ReadonlySet<string> = new Set([
  "ACCOUNT_LAST_USED_STAMP_INTERVAL_SECONDS",
  "ACCOUNT_RECHECK_COOLDOWN_SECONDS",
  "ACCOUNT_TEST_NOW_COOLDOWN_SECONDS",
  "ADMIN_CREDENTIAL_METADATA_TTL_SECONDS",
  "ADMIN_LOGIN_ATTEMPT_WINDOW_MINUTES",
  "ADMIN_LOGIN_LOCKOUT_MINUTES",
  "ADMIN_OIDC_CLOCK_SKEW_SECONDS",
  "ADMIN_OIDC_DISCOVERY_TTL_SECONDS",
  "ADMIN_OIDC_JWKS_TTL_SECONDS",
  "ADMIN_SESSION_ABSOLUTE_HOURS",
  "ADMIN_SESSION_IDLE_MINUTES",
  "ADMIN_SESSION_REVALIDATE_SECONDS",
  "ADMIN_SESSION_TOUCH_INTERVAL_SECONDS",
  "CLAUDE_LOGIN_ASSUMED_LIFETIME_DAYS",
  "CLAUDE_LOGIN_RENEWAL_WARN_DAYS",
  "CLAUDE_SDK_CREDENTIAL_COLD_MARGIN_SECONDS",
  "CLAUDE_SDK_CREDENTIAL_KEEPALIVE_RETRY_MINUTES",
  "CLAUDE_SDK_CREDENTIAL_REFRESH_SKEW_SECONDS",
  "CLAUDE_SDK_USAGE_GAUGE_MIN_INTERVAL_SECONDS",
  "CLIENT_RELEASE_REFRESH_MINUTES",
  "CONNECT_KEY_TTL_DAYS",
  "CONNECT_POLL_INTERVAL_SECONDS",
  "CONNECT_REQUEST_TTL_SECONDS",
  "EGRESS_PROXY_NUDGE_MIN_GAP_SECONDS",
  "EGRESS_PROXY_SWAP_COOLDOWN_MINUTES",
  "EXHAUSTED_RECHECK_FIRST_MINUTES",
  "EXHAUSTED_RECHECK_MAX_MINUTES",
  "IDLE_ACCOUNT_AFTER_DAYS",
  "KEY_CACHE_NEGATIVE_TTL_SECONDS",
  "KEY_CACHE_STALE_ON_ERROR_SECONDS",
  "KEY_CACHE_TTL_SECONDS",
  "LEAST_USED_TOKEN_WINDOW_SECONDS",
  "MODEL_DISCOVERY_RETRY_FIRST_DAYS",
  "MODEL_DISCOVERY_RETRY_MAX_DAYS",
  "MODEL_REFUSAL_TTL_SECONDS",
  "MODEL_REMOVAL_MEMORY_DAYS",
  "RETENTION_AUDIT_DAYS",
  "RETENTION_EMPTY_POOL_DAYS",
  "RETENTION_ORPHAN_CONFIG_DIR_HOURS",
  "RETENTION_REVOKED_KEYS_DAYS",
  "RETENTION_SDK_TRANSCRIPT_HOURS",
  "RETENTION_SESSIONS_HOURS",
  "RETENTION_TASK_RUNS_DAYS",
  "RETENTION_USAGE_DAILY_DAYS",
  "RETENTION_USAGE_DAYS",
  "RETENTION_USAGE_REPORTS_DAYS",
  "ROUTING_MAX_REPORTED_RESET_SECONDS",
  "ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS",
  "SESSION_CACHE_NEGATIVE_TTL_SECONDS",
  "SESSION_CACHE_TTL_SECONDS",
  "TRANSLATION_DROP_LOG_WINDOW_SECONDS",
  "UPSTREAM_STREAM_CAP_MIN_SECONDS",
  "USAGE_BACKFILL_FULL_SCAN_HOURS",
  "USAGE_REPORT_SETTLE_MINUTES",
  "USAGE_SUMMARY_CACHE_SECONDS",
  "VEND_LEASE_DEFAULT_TTL_SECONDS",
  "VEND_LEASE_MAX_TTL_SECONDS",
  "VEND_LEASE_RETENTION_DAYS",
  "VEND_RATE_LIMIT_COOLDOWN_SECONDS",
])

/** Armed through the scheduler's configured jitter, as every `_INTERVAL_MINUTES` cadence is. */
const SCHEDULER_TIMERS: ReadonlySet<string> = new Set([
  "CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS",
  "MODEL_CATALOG_REFRESH_STARTUP_DELAY_SECONDS",
  "OPENROUTER_PRICE_REFRESH_HOURS",
])

/** Armed by `createJitteredRefreshTimer`, whose jitter is a fixed 20%. */
const REFRESH_TIMERS: ReadonlySet<string> = new Set([
  "ACCOUNT_STATUS_WRITE_INTERVAL_MS",
  "CATALOG_REFRESH_SECONDS",
])

export const DURATION_UNITS: ReadonlyArray<readonly [string, number]> = [
  ["_MS", 1],
  ["_SECONDS", 1_000],
  ["_MINUTES", 60_000],
  ["_HOURS", 3_600_000],
  ["_DAYS", 86_400_000],
]

/** Validate after all fields parse so a task's bound includes its configured positive jitter. */
export function validateNumericBounds(raw: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const jitter =
    typeof raw.SCHEDULER_JITTER_FRACTION === "number"
      ? raw.SCHEDULER_JITTER_FRACTION
      : DEFAULT_SCHEDULER_JITTER_FRACTION
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "number") continue
    const unit = DURATION_UNITS.find(([suffix]) => name.endsWith(suffix))?.[1]
    if (unit === undefined) continue
    const timer = !CLOCK_ONLY_DURATIONS.has(name)
    const scheduler = name.endsWith("_INTERVAL_MINUTES") || SCHEDULER_TIMERS.has(name)
    const spread = scheduler ? 1 + jitter : REFRESH_TIMERS.has(name) ? 1.2 : 1
    const maximum = Math.floor((timer ? MAX_TIMER_MS : MAX_DURATION_MS) / (unit * spread))
    if (value > maximum) {
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `must be at most ${maximum}: ${timer ? "timer delay including positive jitter" : "duration"} exceeds the supported millisecond range`,
      })
    }
  }
}
