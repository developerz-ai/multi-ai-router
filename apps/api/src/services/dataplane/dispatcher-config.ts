import type { Dialect } from "@multi-ai-router/core"
import type { Logger } from "../../logging/logger"
import type { SdkInvoker, SdkQuotaStore, SessionStore } from "../../providers"
import type { RateLookup } from "../cost"
import type { CredentialCipher } from "../crypto/cipher"
import type { ReasoningSealer } from "../crypto/reasoning-seal"
import type { ModelCatalogStore } from "../models/store"
import type { FailoverOptions, SelectionOptions } from "../routing"
import type { ThinkingDefaultMatcher } from "../translate"
import type { UsageRecorder } from "../usage"
import type { UsageRequestIdentity } from "../usage/request-identity"
import type { ActiveRequestLease, ActiveRequestRegistry } from "./active-requests"
import type { VerifiedKey } from "./auth/verifier"
import type { BillingRules } from "./billing-rule"
import type { BodyReadOptions } from "./body/read"
import type { HealthStore } from "./health"
import type { KeyRateCheck } from "./key-rate-authority"
import type { RateLimiter } from "./limits"
import type { RecoveryAccess } from "./recovery-access"
import type { TranslationMemoryOptions } from "./translation-memory"
import type {
  DataPlaneClock,
  FetchLike,
  RequestObserver,
  RoutingCatalog,
  UpstreamOperation,
} from "./types"
import type { StreamDeadlines } from "./upstream-deadline"

/**
 * The dispatcher's configuration surface — everything `createDispatcher` is built *with*, split
 * from `orchestrator.ts`, which owns what a request *does*. The two change for different reasons:
 * this file grows a field when the operator gets a knob, that one changes when the lifecycle does.
 */

export interface DispatchOptions {
  readonly selection?: SelectionOptions
  readonly failover?: FailoverOptions
  readonly body?: BodyReadOptions
  /** Headers a client may name its conversation with. See `body/session.ts`. */
  readonly sessionHeaders?: readonly string[]
  /** `UPSTREAM_TIMEOUT_MS`: a non-streamed HTTP attempt's whole deadline, and an SDK attempt's. */
  readonly upstreamTimeoutMs?: number
  /**
   * `CLAUDE_SDK_QUEUE_WAIT_MS`: one request's total wait at the shared Claude concurrency gate. Absent, the
   * gate queues without a bound, as it did before the knob existed.
   */
  readonly claudeQueueWaitMs?: number
  /**
   * A streamed HTTP attempt's first-byte, idle and total clocks (`upstream-deadline.ts`). Absent, a
   * stream is bounded by `upstreamTimeoutMs` alone, as before these clocks existed.
   */
  readonly upstreamStream?: StreamDeadlines
  readonly upstreamErrorMaxBytes?: number
  /** `ROUTING_MAX_REPORTED_RESET_SECONDS`, the health store's own: what a client is told obeys it too. */
  readonly maxReportedResetSeconds?: number
  readonly responseObservationMaxBytes?: number
  /** `UPSTREAM_STREAM_CAP_MIN_SECONDS` in ms: when an upstream-dropped stream is the provider's cap. */
  readonly upstreamStreamCapMinMs?: number
  /** `UPSTREAM_BUFFERED_BODY_MAX_BYTES`: an upstream body the router must read whole (02.9). */
  readonly bufferedBodyMaxBytes?: number
  /** `MAX_TRANSLATION_SSE_FRAME_BYTES`: one translated upstream SSE frame (06 slice). */
  readonly maxTranslationSseFrameBytes?: number
  /** `TRANSLATION_DROP_LOG_WINDOW_SECONDS` in ms: one drop warn per signature per window. */
  readonly translationDropLogWindowMs?: number
  readonly translation?: TranslationOptions
  readonly log?: LogOptions
  /**
   * How long a request whose only obstacle is the router's own recovery hold waits for a permit
   * instead of answering `429` (`recovery-wait.ts`). Absent is no wait: the composition root passes
   * `RECOVERY_REQUEST_WAIT_MS`, and a dispatcher built without it (a test) keeps the immediate `429`.
   */
  readonly recoveryWait?: RecoveryWaitOptions
}

export interface RecoveryWaitOptions {
  /** `RECOVERY_REQUEST_WAIT_MS`. Total per request, across every re-selection. `0` disables. */
  readonly budgetMs: number
  /** How often a waiting request re-reads the snapshot — the coordinator's own tick. */
  readonly intervalMs: number
  /**
   * `RECOVERY_PROBE_WAIT_MS`. Total wait, from the first pause, a request may spend past `budgetMs`
   * while the hold is a recovery probe already on the wire: it rides that probe's outcome instead
   * of answering `429` behind it (plan 101, 12.5 — a 21 s zai probe outlived every 5 s waiter).
   * Absent, or not above `budgetMs`, rides nothing.
   */
  readonly probeBudgetMs?: number
  /**
   * `ROUTING_MODEL_THROTTLE_WAIT_MS`. Total wait per request for a model throttle hold that is the
   * only thing between it and an account (`recovery-wait.ts`, `awaitsModelHold`). Absent or `0`: none.
   */
  readonly modelThrottleBudgetMs?: number
  /**
   * `ownerWaitMs` (`config/cli-ownership.ts`). Total wait per request while the account it would be
   * given is owned by another process: the longest a hand-over takes, or an owner that vanished
   * keeps an account. Absent, or not above `budgetMs`, waits `budgetMs`.
   */
  readonly ownerBudgetMs?: number
}

export interface LogOptions {
  /**
   * How much of an upstream's own error text a failed-attempt log line quotes —
   * `LOG_REASON_MAX_CHARS`, the same knob every other quoted reason in the process obeys. The
   * composition root passes the parsed value; absent means {@link DEFAULT_LOG_REASON_MAX_CHARS}.
   */
  readonly reasonMaxChars?: number
}

/**
 * Mirrors the env schema's default for `LOG_REASON_MAX_CHARS`, so a dispatcher built without the
 * option (a test, an older composition root) bounds the same way the configured one does.
 */
export const DEFAULT_LOG_REASON_MAX_CHARS = 200

export interface TranslationOptions {
  /**
   * The `max_tokens` an Anthropic egress is given when the client's dialect made it optional and
   * the client omitted it. Operator-configured, deliberately generous: a low ceiling would truncate
   * an answer the caller never asked to truncate (`06-protocol-translation.md#known-lossy-edges`).
   */
  readonly defaultMaxTokens?: number
  readonly maximumPendingBytes?: number
  /**
   * Matches an upstream (post-alias) model id against the operator's think-by-default set
   * (`OPENAI_CHAT_THINKING_DEFAULT_MODELS`). Built once from config in composition, not per request.
   * Absent, or matching nothing, means `enable_thinking: false` is never emitted (the default).
   */
  readonly thinkingDefaultModels?: ThinkingDefaultMatcher
  /** What the last turn of each conversation may hold (`translation-memory.ts`); absent, none is kept. */
  readonly reuse?: TranslationMemoryOptions
}

/** Long, because a long completion is a normal response, not a hung one. Configurable. */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 600_000

export interface AccountOwners {
  /** This process owns the account and may use it. */
  readonly eligible: (accountId: string) => boolean
  /** The ones it does not own yet are on their way from the process before this one. */
  readonly arriving: () => boolean
}

export interface DispatcherDeps {
  /** Warm replica ownership. Subscription accounts only; never performs I/O. */
  readonly accountOwners?: AccountOwners
  /**
   * Seals encrypted reasoning a translated response hands the client, per selected account.
   * Omitted, no seal is offered and a translator carries no reasoning across turns.
   */
  readonly reasoningSealer?: ReasoningSealer
  /** What this installation refuses to pay for by the token (`billing-rule.ts`). Absent: nothing. */
  readonly billingRules?: BillingRules
  /** Warm upstream-side metadata; no database lookup during dispatch. */
  readonly modelMetadata?: Pick<ModelCatalogStore, "describe">

  readonly activeRequests?: ActiveRequestRegistry
  readonly recovery?: RecoveryAccess
  readonly catalog: RoutingCatalog
  readonly health: HealthStore
  readonly cipher: Pick<CredentialCipher, "decrypt">
  readonly usage: Pick<UsageRecorder, "record"> & Partial<Pick<UsageRecorder, "recordTerminal">>
  /**
   * Enforces the ceiling stored on the key. Omitted means unlimited — a dispatcher built without
   * one behaves exactly as this router did before limits were enforced.
   */
  readonly limiter?: Pick<RateLimiter, "check">
  /** Synchronous local rights consumption, never I/O or an independently resettable fallback. */
  readonly sharedKeyRateCheck?: KeyRateCheck
  /** Injected so tests need no network and no live provider. Defaults to global `fetch`. */
  readonly fetch?: FetchLike
  /**
   * The Claude subscription transport. Injected for the same reason `fetch` is — no test may spawn
   * a real `claude` CLI. Omitted means this router serves no subscription account, and one selected
   * fails its attempt by name rather than being routed onto some other path.
   */
  readonly invokeSdk?: SdkInvoker
  /**
   * `invokeSdk` answers over direct HTTP (`claude-fast`), which has no pacing of its own: a streamed
   * turn then runs on the same first-byte and idle clocks as any other streamed upstream. A direct
   * turn carries its full history, so selection reads no binding and only a turn that falls back
   * to the Agent SDK resolves its lineage (`sdk-deferred-turn.ts`).
   */
  readonly sdkIsHttp?: boolean
  /**
   * Session -> Account bindings. Omitted, every subscription turn starts a fresh SDK session and
   * routing places it freely — correct, and cold. Present, a bound session is where selection
   * starts and where an SDK resume becomes possible at all (`session-binding.ts`). With
   * `sdkIsHttp`, selection ignores it and only an SDK fallback reads it, so that fallback resumes
   * (or carries) the conversation instead of re-sending the whole transcript.
   */
  readonly sessions?: SessionStore
  /**
   * Where a `rate_limit_event` folds into Account quota state. Omitted, a subscription attempt
   * still classifies a spent window from a later `429` — it just cannot cool the account down a
   * turn early, the way an HTTP driver's parsed headers do.
   */
  readonly quota?: SdkQuotaStore
  /** The operator's warm price overrides. Omitted, attempts price off the shipped table. */
  readonly prices?: RateLookup
  readonly clock?: DataPlaneClock
  /** Injected so a test can drive a recovery wait on its own clock. Defaults to a real timer. */
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>
  readonly logger?: Logger
  /** Notified once per client request, after it ended. Feeds `router_requests_total`. */
  readonly onRequest?: RequestObserver
  /** Awaited session lookup, including cache resolution, connection queue and indexed miss. */
  readonly onBindingWait?: (milliseconds: number) => void
  /**
   * A request through an Account's egress proxy got no answer: the proxy failed, or the attempt's
   * deadline passed before response headers. Brings that Account's proxy check forward
   * (`accounts/egress/nudge.ts`). Synchronous, in memory, never throws; absent, nothing is nudged.
   */
  readonly onProxyUnanswered?: (accountId: string) => void
  readonly options?: DispatchOptions
}

export interface DispatchInput {
  readonly activeRequest?: ActiveRequestLease
  readonly ingress: Dialect
  /**
   * What the called route asks of an Account. Omitted is `messages` — inference, which is what
   * every ingress path but `POST /v1/messages/count_tokens` and `POST /v1/embeddings` performs. It
   * travels with the request rather than being derived from the URL because the URL is the *route's*
   * to know: everything below this line addresses an upstream, and an upstream's path is not the
   * client's.
   */
  readonly operation?: UpstreamOperation
  readonly request: Request
  readonly key: VerifiedKey
  /** The correlation id assigned at ingress and propagated end to end. */
  readonly requestId: string
  /** Production ingress supplies explicit caller-label provenance. */
  readonly identity?: UsageRequestIdentity
}

export interface Dispatcher {
  dispatch(input: DispatchInput): Promise<Response>
}
