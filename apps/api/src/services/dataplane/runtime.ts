import {
  DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS,
  type Dialect,
  type ProviderId,
  type ProviderPriceCeiling,
  type RouterError,
} from "@multi-ai-router/core"
import {
  createSdkWaitBudget,
  type SdkInvoker,
  type SdkQuotaStore,
  type SessionStore,
} from "../../providers"
import type { RateLookup } from "../cost"
import type { CredentialCipher } from "../crypto/cipher"
import type { ReasoningSealer } from "../crypto/reasoning-seal"
import type { UsageRecord } from "../usage"
import type { ActiveRequestLease } from "./active-requests"
import { createAttemptNumbering } from "./attempt-numbering"
import type { SessionKeySource } from "./body/session"
import type { HealthStore } from "./health"
import type { ServableCandidate } from "./plan"
import {
  type OpenRouterPriceList,
  overCeilingRefusal,
  type PriceCeilingOptions,
  priceCeilingFor,
} from "./price-ceiling"
import type { AttemptRecordInput, AttemptTiming } from "./records"
import type { RecoveryAccess } from "./recovery-access"
import type { SdkGateWait, SdkSessionContext } from "./sdk-attempt"
import { createSilentHold, type SilentHold } from "./silent-hold"
import type { DataPlaneClock, FetchLike, UpstreamOperation } from "./types"
import type { StreamDeadlines } from "./upstream-deadline"

/**
 * Everything one client request carries through its failover chain, bundled once.
 *
 * It exists so the chain reads as the sequence of decisions it is, rather than as a function
 * threading eleven arguments. The attribution and timing helpers live here because every attempt
 * of one request shares the same key, session, model, and correlation id — computing them per
 * attempt would be the same values assembled again, with one more place to get them wrong.
 */

export interface RuntimeInput {
  readonly activeRequest?: ActiveRequestLease
  readonly recovery?: RecoveryAccess
  readonly quotaSpentThreshold?: number
  readonly unknownResetRetryAfterSeconds?: number
  readonly maxReportedResetSeconds?: number
  /**
   * `CLAUDE_SDK_QUEUE_WAIT_MS`: how long one request may queue at the shared Claude concurrency gate, in
   * total, before it is told the account or the replica is full. Absent: the queue is unbounded,
   * as it is for a dispatcher built without it (a test).
   */
  readonly queueWaitMs?: number
  readonly health: HealthStore
  readonly cipher: Pick<CredentialCipher, "decrypt">
  readonly call: FetchLike
  /** `DispatcherDeps.onProxyUnanswered`, carried to every HTTP attempt. */
  readonly onProxyUnanswered?: (accountId: string) => void
  /**
   * The Claude subscription transport, when one is wired. The SDK path's counterpart to `call`, and
   * optional for the same reason `call` is injected: the data plane must be dispatchable without a
   * subprocess. Absent, a subscription candidate fails its attempt by name — see `sdk-attempt.ts`.
   */
  readonly invokeSdk?: SdkInvoker
  /**
   * Session lineage, when the deployment has a store for it. Only an Agent-SDK launch reads it: an
   * HTTP session's placement is recomputed by rendezvous hashing and hopping costs a cold cache,
   * while an SDK session id resumes on exactly one account (docs/idea/11-anthropic-agent-sdk.md §4).
   * With {@link sdkIsHttp} that launch is a fast-mode fallback, and only it reads the store.
   */
  readonly sessions?: SessionStore
  /**
   * Where a `rate_limit_event` folds into Account quota state. Only the Agent-SDK path reads it: an
   * HTTP driver's reading is parsed straight off its own response and needs no store beside it.
   */
  readonly quota?: SdkQuotaStore
  /**
   * The operator's price overrides, warm and read synchronously. Absent, every attempt prices off
   * the table shipped in the image — which is also what a router booted without a price book does.
   */
  readonly prices?: RateLookup
  /** How this request's session key was obtained. Decides whether the never-resume rules apply. */
  readonly sessionKeySource: SessionKeySource
  /** The client named its own agent session, so its tool rounds may resume (`body/session.ts`). */
  readonly clientToolLoop?: boolean
  readonly clock: DataPlaneClock
  readonly timeoutMs: number
  /** A streamed HTTP attempt's clocks (`upstream-deadline.ts`). Absent: `timeoutMs` bounds it all. */
  readonly streamDeadlines?: StreamDeadlines
  /**
   * `DispatcherDeps.sdkIsHttp`: the subscription transport is direct HTTP, so lineage is resolved
   * only for a turn that falls back to the Agent SDK (`SdkAttemptInput.sessionOnFallback`).
   */
  readonly sdkIsHttp?: boolean
  /** The same clocks for a streamed Agent-SDK attempt; set when its transport is direct HTTP. */
  readonly sdkStreamDeadlines?: StreamDeadlines
  /** Binds an upstream's encrypted reasoning to the account that issued it (`crypto/reasoning-seal.ts`). */
  readonly reasoningSealer?: ReasoningSealer
  readonly bodyReadMs?: number
  /** Request body size in bytes, already known from the tracked read; feeds size-bucketed overhead. */
  readonly bodyBytes?: number
  /** Time spent asleep in the recovery wait so far; read at record time, since it accrues later. */
  readonly recoveryWaitMs?: () => number
  /** Adds a deliberate wait (an overload pause) to {@link recoveryWaitMs}: asleep is not router work. */
  readonly onWaited?: (milliseconds: number) => void
  readonly errorMaxBytes?: number
  readonly responseObservationMaxBytes?: number
  /** `UPSTREAM_STREAM_CAP_MIN_SECONDS` in ms (`stream-cap.ts`). Absent: the module default. */
  readonly streamCapMinMs?: number
  /** `UPSTREAM_BUFFERED_BODY_MAX_BYTES` (`relay-body-read.ts`). Absent: the module default. */
  readonly bufferedBodyMaxBytes?: number
  /** `MAX_TRANSLATION_SSE_FRAME_BYTES`: one translated SSE frame's ceiling. Absent: unbounded. */
  readonly translationFrameMaxBytes?: number
  readonly record: (record: UsageRecord) => void
  readonly recordTerminal?: (record: UsageRecord) => void
  readonly selectTerminal?: (winner: UsageRecord | undefined) => void
  /** Correlation id shared by every attempt of this request. */
  readonly correlationId: string
  /** The transport's id (`x-router-request-id`), echoed as `router.request_id` in a stream's end. */
  readonly requestId?: string
  readonly apiKeyId: string
  /** Every capped key's OpenRouter ceiling (`OPENROUTER_MAX_PRICE_*`); resolved per key below. */
  readonly priceCeilings?: PriceCeilingOptions
  /** OpenRouter's warm price list (`DispatcherDeps.openRouterPrices`). */
  readonly openRouterPrices?: OpenRouterPriceList
  readonly sessionKey: string
  /** Exactly what the client asked for. Never substituted. */
  readonly model: string
  /**
   * The client's own safe `x-request-id`, including UUIDs. Null when no label was supplied.
   * Provenance is explicit; the label is never the attempt join key.
   */
  readonly clientRequestId: string | null
  /** Which ingress surface the client called. Fixed per route, never sniffed from the body. */
  readonly ingressDialect: Dialect
  /** What that surface asks of an Account. Fixed per route, for the same reason. */
  readonly operation: UpstreamOperation
  /** Monotonic reading taken the instant the request entered the router. */
  readonly requestStarted: number
}

export type AttemptAttribution = Omit<
  AttemptRecordInput,
  "tokens" | "timing" | "outcome" | "streamed" | "httpStatus" | "errorClass"
>

export interface DispatchRuntime extends RuntimeInput {
  /** This request's key's OpenRouter `max_price` ceiling; absent for an uncapped key. */
  readonly priceCeiling?: ProviderPriceCeiling
  /**
   * The capped key's pre-check (`price-ceiling.ts`): a refusal for an OpenRouter candidate listed
   * above the ceiling, `null` otherwise. Absent for an uncapped key or with no price list.
   */
  readonly overCeiling?: (provider: ProviderId, upstreamModel: string) => RouterError | null
  /** This request's session identity, assembled once. Undefined when no store is wired. */
  readonly session: SdkSessionContext | undefined
  /** One per request, so every attempt and every recovery re-run of its chain shares it. */
  readonly silentHold: SilentHold | undefined
  /**
   * This request's gate wait, made on first use so a request that never reaches a subscription
   * account allocates nothing. One budget for the whole request: every attempt, the fast
   * transport's fallback to the SDK and a busy-session retry draw on what is left. A recovery-wait
   * re-run of the chain is the same request and shares it. Undefined: no bound is configured.
   */
  readonly gateWait: (() => SdkGateWait) | undefined
  /** `attempt` is the running chain's own; the row carries the request's (`attempt-numbering.ts`). */
  attribution(attempt: number, servable: ServableCandidate): AttemptAttribution
  /**
   * Router overhead is total router time minus time spent waiting on upstreams.
   *
   * `upstreamMs` is that wait accumulated across the whole request, **including the attempt being
   * recorded** — the caller closes its own span before calling, because only the caller knows when
   * its attempt started and stopped waiting: the span opens after the body was converted, and a
   * stream settles well after the chain returned.
   *
   * `firstByteAt` is a monotonic reading taken when the first byte was relayed, or undefined when
   * none was. Undefined records as NULL, never as zero: a TTFB of 0 ms is a claim nobody measured.
   */
  timing(
    startedAt: Date,
    attemptStarted: number,
    upstreamMs: number,
    firstByteAt?: number,
  ): AttemptTiming
  /** The attribution for a failure that happened before any account was selected. */
  preflightAttribution(): AttemptAttribution
}

export function createRuntime(input: RuntimeInput): DispatchRuntime {
  const shared = {
    correlationId: input.correlationId,
    clientRequestId: input.clientRequestId,
    apiKeyId: input.apiKeyId,
    sessionKey: input.sessionKey,
    model: input.model,
    ingressDialect: input.ingressDialect,
    bodyBytes: input.bodyBytes,
    // Carried on the attribution rather than read at write time: every attempt of one request must
    // price against the same book, including the preflight failure that never chose an account.
    ...(input.prices === undefined ? {} : { prices: input.prices }),
  }

  const numbering = createAttemptNumbering()
  const store = input.sessions
  const queueWaitMs = input.queueWaitMs
  let gateWait: SdkGateWait | undefined

  const priceCeiling = priceCeilingFor(input.priceCeilings, input.apiKeyId)
  return {
    ...input,
    ...(priceCeiling === undefined ? {} : { priceCeiling }),
    ...(priceCeiling === undefined || input.openRouterPrices === undefined
      ? {}
      : { overCeiling: overCeilingRefusal(priceCeiling, input.openRouterPrices) }),

    gateWait:
      queueWaitMs === undefined
        ? undefined
        : () =>
            (gateWait ??= {
              budget: createSdkWaitBudget(queueWaitMs),
              retryAfterSeconds:
                input.unknownResetRetryAfterSeconds ?? DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS,
            }),

    silentHold:
      input.streamDeadlines === undefined ? undefined : createSilentHold(input.streamDeadlines),

    session:
      store === undefined || input.sessionKeySource === "unbound"
        ? undefined
        : {
            store,
            apiKeyId: input.apiKeyId,
            sessionKey: input.sessionKey,
            keySource: input.sessionKeySource,
            clientToolLoop: input.clientToolLoop === true,
          },

    selectTerminal: (winner) => {
      numbering.chainEnded()
      input.selectTerminal?.(winner)
    },

    attribution: (attempt, servable) => ({
      ...shared,
      attempt: numbering.of(attempt),
      accountId: servable.account.id,
      // The pool whose policy ordered this account. Not recoverable by a later join: an account
      // sits in many pools and membership changes, so which one was in play is a fact about the
      // request, not about the account.
      poolId: servable.candidate.poolId,
      provider: servable.account.driver.provider,
      upstreamModel: servable.upstreamModel,
      egressMode: servable.egressMode,
      // The selected account's own billing mode, which is what decides whether this attempt's cost
      // is spend or an attribution. Read here rather than at write time for the same reason the
      // price book is: every attempt of one request is priced against the world as it was.
      billing: servable.account.billing,
    }),

    preflightAttribution: () => ({
      ...shared,
      attempt: numbering.next(),
      // No account was selected, so there is no pool and no egress path. Null is the honest
      // value here, not a default standing in for one.
      accountId: null,
      poolId: null,
      provider: null,
      upstreamModel: null,
      egressMode: null,
    }),

    timing: (startedAt, attemptStarted, upstreamMs, firstByteAt) => {
      const elapsed = input.clock.elapsed()
      return {
        startedAt,
        finishedAt: input.clock.now(),
        latencyMs: elapsed - attemptStarted,
        bodyReadMs: input.bodyReadMs ?? 0,
        recoveryWaitMs: input.recoveryWaitMs?.() ?? 0,
        totalMs: elapsed - input.requestStarted,
        upstreamMs,
        // Measured from when the request entered the router, not from when this attempt began:
        // what the client experiences includes every failover that preceded the byte.
        ...(firstByteAt === undefined
          ? {}
          : {
              ttfbMs: firstByteAt - input.requestStarted,
              // The account's half alone, for the per-model series (`records.ts`).
              attemptTtfbMs: firstByteAt - attemptStarted,
            }),
      }
    },
  }
}
