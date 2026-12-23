import { createHttpDriver } from "../driver"
import { messageRule, typeRule } from "../failure/classify"
import { readErrorFacts } from "../failure/error-body"
import { wordingOf } from "../failure/wording"
import { parseInstant } from "../rate-limit/duration"
import { parseRateLimitHeaders } from "../rate-limit/parse"
import type { ProviderDriver, RateLimitSignal, UpstreamResponse } from "../types"

/**
 * `anthropic-api` — a pay-as-you-go console key. Ordinary HTTP, and **unrelated to the Claude
 * subscription path**: no subprocess, no `CLAUDE_CONFIG_DIR`, no `claude` CLI. Subscriptions go
 * through the Agent SDK and are not served by any driver in this directory
 * (docs/idea/11-anthropic-agent-sdk.md).
 */

/**
 * Provenance: docs/idea/03-providers.md registry table. Blast radius: every `anthropic-api`
 * request; an Account may override it for a proxy or a regional endpoint.
 */
const BASE_URL = "https://api.anthropic.com"

/**
 * Provenance: Anthropic's prompt-caching docs — a top-level `cache_control: {type: "ephemeral"}` on
 * a Messages request is automatic caching, GA with no beta header, counted toward the cap of four
 * breakpoints. Blast radius: every OpenAI-wire request translated to an `anthropic-api` account that
 * states no marker of its own; without it that request caches nothing and an agent loop re-bills its
 * whole prefix every turn (a 1.25x write on turn 1, repaid from turn 2).
 */
const AUTOMATIC_CACHE = true

/**
 * Provenance: Anthropic answers a spent console balance with `400 invalid_request_error` whose
 * message is "Your credit balance is too low to access the Anthropic API…". Blast radius: without
 * this rule that response classifies as `invalid-request`, the account keeps being selected, and
 * every request fails identically until a human notices.
 *
 * Anchored at the start, on that status and type only: Anthropic's `404 not_found_error` echoes the
 * requested name as `model: <name>`, and a client naming its model "credit balance is too low" must
 * not park the key `exhausted` (sweep 101, 04.1).
 */
const CREDIT_BALANCE_TOO_LOW = /^your credit balance is too low/i

/**
 * Provenance: platform.claude.com/docs/en/api/rate-limits, "Spend limits", read 2026-12-22. A limit the
 * operator set answers `400 invalid_request_error` "You have reached your specified [workspace] API
 * usage limits"; the usage tier's own cap answers `429 rate_limit_error` "You have reached your API
 * usage limits: …". Both end "You will regain access on 2026-09-01 at 00:00 UTC", the only place the
 * reset is stated, so a clock reopens either. Blast radius: without it the `400` stops the chain at a
 * key that stays selectable, and the `429` is asked again every few minutes until the month turns.
 */
const SPEND_LIMIT = /^you have reached your (?:specified )?(?:workspace )?api usage limits/i
const SPEND_LIMIT_GUARD = {
  statuses: [400, 429],
  types: ["invalid_request_error", "rate_limit_error"],
}
const REGAIN_AT = /regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}) UTC/i

/** The headers, then a spent limit's own reset, which only its message states. */
function parseAnthropicRateLimit(response: UpstreamResponse): RateLimitSignal | null {
  const fromHeaders = parseRateLimitHeaders(response)
  const message = wordingOf(readErrorFacts(response.body).message) ?? ""
  if (!SPEND_LIMIT_GUARD.statuses.includes(response.status) || !SPEND_LIMIT.test(message))
    return fromHeaders
  const stated = REGAIN_AT.exec(message)
  const resetsAt = stated === null ? null : parseInstant(`${stated[1]}T${stated[2]}Z`)
  if (resetsAt === null) return fromHeaders
  return {
    ...fromHeaders,
    limited: true,
    resetsAt,
    resetSource: "provider-reported",
    windows: fromHeaders?.windows ?? [],
  }
}

const driver = createHttpDriver({
  id: "anthropic-api",
  surfaces: [{ dialect: "anthropic", baseUrl: BASE_URL, cacheControl: AUTOMATIC_CACHE }],
  parseRateLimit: parseAnthropicRateLimit,
  rules: [
    messageRule("rate-limited", "anthropic:spend-limit", SPEND_LIMIT, SPEND_LIMIT_GUARD),
    messageRule("credits-exhausted", "anthropic:credit-balance-too-low", CREDIT_BALANCE_TOO_LOW, {
      statuses: [400],
      types: ["invalid_request_error"],
    }),
    typeRule("credits-exhausted", "anthropic:billing_error", ["billing_error"]),
    typeRule("rate-limited", "anthropic:rate_limit_error", ["rate_limit_error"]),
    // Anthropic's own busy backend (`529`): retried with backoff, never held against the key.
    typeRule("overloaded", "anthropic:overloaded_error", ["overloaded_error"]),
    typeRule("server-error", "anthropic:api_error", ["api_error"]),
  ],
})

export const anthropicApiDriver: ProviderDriver = {
  ...driver,
  // The idle keepalive/probe's one minimal turn: the cheapest current model this provider serves.
  // Provenance: carried from `scheduler/tasks/idle-account-probe.ts` IDLE_PROBE_MODELS (sweep 101).
  idleProbeModel: "claude-haiku-4-5-20251001",
}
