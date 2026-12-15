import type {
  AccountBilling,
  Dialect,
  EgressMode,
  ProviderId,
  UsageOutcome,
} from "@multi-ai-router/core"
import { type CostEstimate, estimateCost, type RateLookup, UNKNOWN_COST } from "../cost"
import type { FailureKind } from "../routing"
import type { UsageRecord } from "../usage"
import { errorClassOf, outcomeOf, type TokenCounts, USAGE_SUCCESS, ZERO_TOKENS } from "../usage"

/**
 * Building the per-attempt usage record.
 *
 * Kept apart from the dispatch loop because it is pure bookkeeping over values the loop already
 * has: which key, which account, which attempt, how long, how it ended. One row per **attempt** —
 * a request that failed over twice writes three, joined by the correlation id.
 *
 * `routerOverheadMs` is the record's half of `router_overhead_seconds`: total router-observed time
 * minus the time spent waiting on upstreams. A regression in it is a bug, so it is computed rather
 * than estimated, and it never goes negative on a clock hiccup.
 *
 * Cost is the one derived field, and it is derived *here* rather than at read time because the price
 * table and the account's alias map both change: what a report needs is what the attempt cost when
 * it ran, not what the same tokens would cost today.
 */

export interface AttemptTiming {
  readonly startedAt: Date
  readonly finishedAt: Date
  /** Wall time of this attempt, upstream included. */
  readonly latencyMs: number
  /** Router-observed time for the whole request so far. */
  readonly totalMs: number
  /** Awaited upload time; separate from parsing and other router work. */
  readonly bodyReadMs?: number
  /**
   * Time asleep waiting out the router's own recovery hold. A deliberate wait, not router work:
   * counted as overhead it put prod's passthrough p99 on the waiter's 250 ms grid (plan 101, 12.4).
   */
  readonly recoveryWaitMs?: number
  /**
   * Time spent **waiting on upstreams** for the whole request so far, this attempt included. On a
   * streamed success that is the drain too: relaying is waiting, not working, and excluding it
   * would put the entire generation into `routerOverheadMs`.
   *
   * An HTTP attempt's span opens at its fetch, so the conversion, the alias rewrite, the decrypt and
   * the header build stay on the router's side of the subtraction, where a regression in any of them
   * is meant to show. An Agent-SDK attempt's opens at dispatch: its slot wait, its subprocess and the
   * fast transport's request preparation all count as upstream. So does observing a relayed body.
   */
  readonly upstreamMs: number
  /**
   * Time to the first relayed byte, when one was relayed.
   *
   * Separate from `latencyMs` because only this one can catch a violation of the zero-added
   * time-to-first-token rule: total latency is dominated by generation time, so a relay that
   * started buffering would barely move it.
   */
  readonly ttfbMs?: number
  /**
   * This attempt's own time to its first relayed byte: from the attempt's start, so no earlier
   * failover, selection or recovery wait — only the account's answer time plus this attempt's
   * request preparation. Feeds `router_upstream_ttfb_seconds`; `ttfbMs` above stays the client's.
   */
  readonly attemptTtfbMs?: number
}

/**
 * Everything the record needs that the dispatch loop already knows.
 *
 * The optional members are the ones a caller may genuinely not have: an attempt that never selected
 * an account has no pool and no egress mode, and a non-streamed or failed attempt has no first
 * byte. Absent is recorded as NULL, never as zero — a TTFB of 0 ms is a claim nobody measured.
 */
export interface AttemptRecordInput {
  /** Mint once at event construction, before queue admission; injected in deterministic fixtures. */
  readonly eventId?: string
  readonly responseStatus?: number | null
  readonly correlationId: string
  readonly clientRequestId?: string | null
  readonly attempt: number
  readonly apiKeyId: string
  readonly accountId: string | null
  readonly poolId?: string | null
  readonly provider: ProviderId | null
  readonly sessionKey: string | null
  readonly model: string | null
  readonly upstreamModel: string | null
  readonly ingressDialect?: Dialect | null
  readonly egressMode?: EgressMode | null
  readonly tokens?: TokenCounts
  /**
   * Whether this attempt is priced at all. Default true.
   *
   * `false` is not "it cost zero" — it is "there is no completion here to price". A `count_tokens`
   * answer measures a prompt nobody ran, and zeroed counts against a model the table *does* price
   * come back as `metered $0.000000`, which reads as a free completion rather than as no completion
   * at all. That the shape of the answer depended on whether the model happened to be in the price
   * book was the bug: the same request recorded `NULL` on one model and `0.000000` on the next.
   */
  readonly priced?: boolean
  /**
   * Whether `tokens` is a measurement. Default true. `false` is a completion whose upstream never
   * stated usage the router could read (`usage/usage-unread.ts`): the counts measure nothing, so
   * the row records them as null and the attempt prices as `unknown` rather than as a free
   * completion. Absent `tokens` records null the same way.
   */
  readonly usageRead?: boolean
  /**
   * How the selected account is billed, which decides whether a priced attempt is reported as
   * spend or as an attribution. Absent is `metered` — the value an attempt that never selected an
   * account would have anyway, and the one an unstated account row holds.
   */
  readonly billing?: AccountBilling
  /** The operator's price book, when one is wired. Absent prices off the shipped table. */
  readonly prices?: RateLookup
  /** Dollars the upstream said it billed (`ResponseObservationFacts.reportedCost`), if any. */
  readonly reportedCost?: number | null
  /** Request body size in bytes; metrics-only, feeds body-size-bucketed overhead. */
  readonly bodyBytes?: number | null
  readonly timing: AttemptTiming
  readonly outcome: UsageOutcome
  readonly streamed: boolean
  readonly httpStatus: number | null
  readonly errorClass: string | null
}

/**
 * What one attempt cost: the single pricing path behind both the `UsageRecord` and the `usage.cost`
 * a translated response states (`relay-cost.ts`), so the two can never disagree.
 *
 * Priced on the model that went upstream, not on the one the client asked for: the account's alias
 * map decides which name the upstream billed.
 */
export function attemptCost(
  input: Pick<
    AttemptRecordInput,
    | "priced"
    | "usageRead"
    | "provider"
    | "upstreamModel"
    | "accountId"
    | "billing"
    | "prices"
    | "reportedCost"
  > & { readonly tokens: TokenCounts },
): CostEstimate {
  if (input.priced === false || input.usageRead === false || input.upstreamModel === null)
    return UNKNOWN_COST
  return estimateCost({
    provider: input.provider,
    model: input.upstreamModel,
    ...(input.accountId === null ? {} : { accountId: input.accountId }),
    tokens: input.tokens,
    ...(input.billing === undefined ? {} : { billing: input.billing }),
    ...(input.prices === undefined ? {} : { prices: input.prices }),
    ...(input.reportedCost === undefined ? {} : { reportedCost: input.reportedCost }),
  })
}

/** The record's counts: null across the board when nothing was measured, never zeros. */
function recordedCounts(
  tokens: TokenCounts | undefined,
  usageRead: boolean | undefined,
): Pick<
  UsageRecord,
  "tokensIn" | "tokensOut" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens"
> {
  if (tokens === undefined || usageRead === false)
    return {
      tokensIn: null,
      tokensOut: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    }
  return {
    tokensIn: tokens.tokensIn,
    tokensOut: tokens.tokensOut,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheWriteTokens: tokens.cacheWriteTokens,
    reasoningTokens: tokens.reasoningTokens ?? null,
  }
}

export function attemptRecord(input: AttemptRecordInput): UsageRecord {
  const { ttfbMs, attemptTtfbMs } = input.timing
  // Pricing is unchanged by the null record: an attempt with no response prices zero tokens.
  const cost = attemptCost({ ...input, tokens: input.tokens ?? ZERO_TOKENS })
  return {
    eventId: input.eventId ?? crypto.randomUUID(),
    responseStatus: input.responseStatus ?? null,
    correlationId: input.correlationId,
    clientRequestId: input.clientRequestId ?? null,
    attempt: input.attempt,
    apiKeyId: input.apiKeyId,
    accountId: input.accountId,
    poolId: input.poolId ?? null,
    provider: input.provider,
    sessionKey: input.sessionKey,
    model: input.model,
    upstreamModel: input.upstreamModel,
    ingressDialect: input.ingressDialect ?? null,
    egressMode: input.egressMode ?? null,
    ...recordedCounts(input.tokens, input.usageRead),
    costEstimate: cost.costEstimate,
    costBasis: cost.costBasis,
    latencyMs: Math.max(0, Math.round(input.timing.latencyMs)),
    ttfbMs: ttfbMs === undefined ? null : Math.max(0, Math.round(ttfbMs)),
    attemptTtfbMs: attemptTtfbMs === undefined ? null : Math.max(0, Math.round(attemptTtfbMs)),
    bodyBytes: input.bodyBytes ?? null,
    routerOverheadMs: Math.max(
      0,
      Math.round(
        input.timing.totalMs -
          input.timing.upstreamMs -
          (input.timing.bodyReadMs ?? 0) -
          (input.timing.recoveryWaitMs ?? 0),
      ),
    ),
    outcome: input.outcome,
    streamed: input.streamed,
    httpStatus: input.httpStatus,
    errorClass: input.errorClass,
    startedAt: input.timing.startedAt,
    finishedAt: input.timing.finishedAt,
  }
}

export const SUCCESS_OUTCOME = USAGE_SUCCESS

/**
 * The outcome an upstream failure is recorded under.
 *
 * `quota_exhausted` and `credits_exhausted` stay distinct all the way into the row: one comes back
 * on a clock, the other needs a human, and a report that folds them together makes a dead pool look
 * merely throttled.
 *
 * The kinds that are nobody's quota problem — a 5xx, a refused connection, an SDK session the
 * account no longer knows — report as `upstream_error`, and a malformed request as `client_error`.
 * All four used to land on `no_healthy_account`, which told an operator the pool was out of
 * capacity when the provider had a bad minute or the caller sent bad JSON. `httpStatus` separates
 * "the upstream answered with an error" from "we never reached it": an integer versus NULL.
 */
const FAILURE_OUTCOMES: Readonly<Record<FailureKind, UsageOutcome>> = {
  "rate-limited": "quota_exhausted",
  "credits-exhausted": "credits_exhausted",
  auth: "upstream_auth_failed",
  timeout: "upstream_timeout",
  connection: "upstream_error",
  "server-error": "upstream_error",
  overloaded: "upstream_error",
  // A capacity fault with no upstream reached (`usage.ts`): the gate was full, not the provider.
  "account-full": "no_healthy_account",
  "router-full": "no_healthy_account",
  "client-error": "client_error",
  // The caller named a model this account does not serve: a client-side choice, not a pool fault.
  // Recorded only when no other account served it either — a failover that succeeds records success.
  "model-unsupported": "client_error",
  "stale-session": "upstream_error",
  "busy-session": "upstream_error",
}

export function failureOutcome(kind: FailureKind): UsageOutcome {
  return FAILURE_OUTCOMES[kind]
}

export { errorClassOf, outcomeOf }
