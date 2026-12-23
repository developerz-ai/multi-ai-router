import { createHttpDriver } from "../driver"
import { codeRule, messageRule } from "../failure/classify"
import { readErrorFacts } from "../failure/error-body"
import { wordingOf } from "../failure/wording"
import { parseInstant } from "../rate-limit/duration"
import { parseRateLimitHeaders } from "../rate-limit/parse"
import type { ProviderDriver, RateLimitSignal, UpstreamResponse } from "../types"
import { zaiQuotaRead } from "./zai-quota"

/**
 * `zai` — two compatible surfaces, and the Account picks one. The choice decides the endpoint
 * *and* the auth header form, so both live on the surface. Either way the key travels as
 * `Authorization: Bearer`; the Anthropic surface adds `anthropic-version` and nothing else.
 *
 * Prepaid balance, own model ids (`glm-5.2`, `glm-4.7`) — an Account here usually maps
 * `sonnet` -> `glm-4.7` in its alias map. The driver ships no default aliases: a name the
 * operator did not map passes through untouched.
 */

/**
 * Provenance: docs/idea/03-providers.md registry table. Anthropic is the default surface because
 * the primary client (Claude Code) speaks it, so an Account that states no preference passes
 * through rather than translating. Blast radius: every `zai` request.
 */
const ANTHROPIC_BASE_URL = "https://api.z.ai/api/anthropic"
const OPENAI_BASE_URL = "https://api.z.ai/api/coding/paas/v4"

/**
 * Provenance: z.ai / GLM numeric error codes, returned as `error.code` on both surfaces
 * (docs.z.ai/api-reference/api-code, read 2026-11-23). `1113` is a drained balance. `1309` (Coding
 * Plan expired), `1314` (enterprise package expired) and `1315` (a key limited to another product)
 * also need a human, though all three arrive as a `429`. `130x` is throttling, `1305` the shared
 * service overloaded, `100x` auth; `1211` is an unknown model and `1311` one the plan does not carry.
 * Blast radius: without these a dead balance or an expired plan reads as a throttle and is retried on
 * a clock forever. Expect drift; this is the one file to fix when it happens.
 */
const BALANCE_CODES = ["1113", "1112"]
const PLAN_ENDED_CODES = ["1309", "1314", "1315"]
const THROTTLE_CODES = ["1302", "1303", "1304"]
const OVERLOADED_CODES = ["1305"]
const MODEL_CODES = ["1211", "1311"]
const AUTH_CODES = ["1000", "1001", "1002", "1003", "1004"]

/**
 * Provenance: observed live, 2026-07-27 — a coding plan whose window is spent answers
 * `429 {"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at
 * 2026-08-01 10:03:40"}}` on both surfaces.
 *
 * `rate-limited`, not `credits-exhausted`: the plan states its own reset, so a clock revives it and
 * CLAUDE.md non-negotiable 7 puts it in `cooling_down`. Blast radius of losing this code is only
 * the signal's provenance — a 429 already defaults to `rate-limited` — but the reset instant it
 * carries is not recoverable any other way; see {@link parseZaiReset}.
 *
 * `1308` and `1316`-`1321` are the same wall by the hour or the week (docs.z.ai, as above). `1316` and
 * `1317` word it `Usage limit reached for the past 5 hours. Insufficient balance for extra usage.
 * Resets at …`, so the codes must be read ahead of the balance wording, which would park the account.
 */
const WINDOW_CODES = ["1308", "1310", "1316", "1317", "1318", "1319", "1320", "1321"]

/**
 * The wording backstop for a balance code z.ai did not send. The codes above are the verdict; this
 * reads only the statuses a drained balance arrives on — never a `404`, where an upstream echoes the
 * model name — and never a bare "account balance", which also merely *describes* one ("check your
 * account balance"). Quoted echoes are stripped before any rule runs (sweep 101, 04.1).
 */
const INSUFFICIENT_BALANCE = /insufficient balance|balance is insufficient/i
const BALANCE_STATUSES = [400, 402, 429]

/**
 * z.ai reports a plan window's reset **only in the error message**, never in a header — the 429
 * carries no `retry-after` and no `x-ratelimit-*` at all (verified against the live endpoint).
 *
 * Without this, `parseRateLimitHeaders` yields `resetSource: "unknown"`, the breaker falls back to
 * its exponential backoff, and that backoff is capped at `DEFAULT_MAX_BACKOFF_MS` (5 minutes). A
 * *weekly* window would therefore be re-probed every five minutes for days — thousands of requests
 * upstream to relearn a fact z.ai stated exactly once.
 */
const RESET_AT = /resets? at\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/i

/**
 * The stamp carries no offset. It is **UTC+8**, established by comparing z.ai's own request-id
 * prefix (`202607280616…`) against the UTC instant the response was received (2026-07-27 22:16Z) —
 * an eight-hour lead, i.e. Asia/Shanghai, where Zhipu operates.
 *
 * Blast radius if they ever move to UTC: the router waits eight hours longer than it must before
 * probing. That direction is deliberate on a guess — reading the stamp as UTC when it is in fact
 * UTC+8 would park a *recovered* account for eight extra hours, whereas probing early costs one
 * more 429 — but it is not a guess here, and this is the one line to change if it drifts.
 */
const ZAI_UTC_OFFSET = "+08:00"

/** The reset instant z.ai buries in its message, or `null` when it stated none. */
export function parseZaiReset(body: unknown): Date | null {
  const message = wordingOf(readErrorFacts(body).message)
  if (message === undefined) return null
  const match = RESET_AT.exec(message)
  if (!match?.[1] || !match[2]) return null
  return parseInstant(`${match[1]}T${match[2]}${ZAI_UTC_OFFSET}`)
}

/**
 * Headers first — z.ai may start sending them, and they win nothing by being ignored — then the
 * message-borne reset folded in on top. A window z.ai named is a window it is enforcing *now*, so
 * the reading is `limited` and `provider-reported`, not an estimate of ours.
 */
function parseZaiRateLimit(response: UpstreamResponse): RateLimitSignal | null {
  const fromHeaders = parseRateLimitHeaders(response)
  const resetsAt = parseZaiReset(response.body)
  if (resetsAt === null) return fromHeaders

  return {
    ...fromHeaders,
    limited: true,
    resetsAt,
    resetSource: "provider-reported",
    windows: [
      ...(fromHeaders?.windows ?? []),
      {
        // z.ai's own word for it, kept rather than mapped: the plan is sold as a weekly/monthly
        // allowance and the console should say what the operator bought.
        limiter: "weekly-monthly",
        utilization: 1,
        // The plan is silent until the moment it is spent — there is no headroom reading to take
        // between one 429 and the next.
        utilizationSource: "threshold-triggered",
        resetsAt,
        resetSource: "provider-reported",
      },
    ],
  }
}

export const zaiDriver: ProviderDriver = {
  ...createHttpDriver({
    id: "zai",
    surfaces: [
      // Verified: the operator drives this endpoint with Claude Code's `ANTHROPIC_AUTH_TOKEN`,
      // i.e. `Authorization: Bearer`. Blast radius of `x-api-key` here: an unexpected header a
      // vendor may reject or log.
      {
        dialect: "anthropic",
        baseUrl: ANTHROPIC_BASE_URL,
        anthropicAuth: "vendor-bearer",
        thinkingOnByDefault: true,
      },
      { dialect: "openai-chat", baseUrl: OPENAI_BASE_URL },
    ],
    parseRateLimit: parseZaiRateLimit,
    rules: [
      codeRule("credits-exhausted", "zai:balance-code", BALANCE_CODES),
      codeRule("credits-exhausted", "zai:plan-ended", PLAN_ENDED_CODES),
      codeRule("rate-limited", "zai:window-exhausted", WINDOW_CODES),
      messageRule("credits-exhausted", "zai:insufficient-balance", INSUFFICIENT_BALANCE, {
        statuses: BALANCE_STATUSES,
      }),
      codeRule("rate-limited", "zai:throttle-code", THROTTLE_CODES),
      codeRule("overloaded", "zai:overloaded", OVERLOADED_CODES),
      codeRule("model-unsupported", "zai:model-code", MODEL_CODES),
      codeRule("auth", "zai:auth-code", AUTH_CODES),
    ],
  }),
  quotaRead: zaiQuotaRead,
  // The idle keepalive/probe's one minimal turn: the cheapest current model this provider serves.
  // Provenance: carried from `scheduler/tasks/idle-account-probe.ts` IDLE_PROBE_MODELS (sweep 101).
  idleProbeModel: "glm-4.6",
}
