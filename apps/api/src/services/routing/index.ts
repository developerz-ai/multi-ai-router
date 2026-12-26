/**
 * The routing engine's public API.
 *
 * Every export here is a **pure function over an injected snapshot**: the clock, account health,
 * pool membership, the key's scope, and any existing Session -> Account binding all arrive as
 * arguments. Nothing reads a clock, opens a socket, touches Postgres, or takes a lock — the
 * router sits in the hot path of every request, and `01-architecture.md`'s overhead budget makes
 * that a requirement rather than a preference.
 *
 * The chain, in the order a request walks it:
 *
 * 1. {@link resolveScope} — key scope ∩ pool membership, per pool, never widened.
 * 2. {@link filterCandidates} — active, not cooling, not exhausted, has quota, supports the model.
 * 3. {@link decideBinding} — an existing binding is honored, blocked, or invalidated (refused for
 *    this turn; the SDK attempt elsewhere carries the transcript).
 * 4. {@link runPolicy} — one of six orderings, all of which respect the binding.
 * 5. {@link planNextAttempt} — bounded failover, and nothing at all once bytes are on the wire.
 * 6. {@link recordFailure} / {@link recordSuccess} — the breaker's state transitions.
 *
 * {@link selectAccounts} runs 1-4 in one call and returns the ordered candidates plus the
 * decision behind them.
 */

export {
  backoffMs,
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_MAX_REPORTED_RESET_SECONDS,
  JITTER_FRACTION,
} from "./backoff"
export type { BilledAccount, BillingRule } from "./billing-rule"
export { carryBlockedBinding, decideBinding } from "./binding"
export {
  type BreakerOptions,
  type BreakerPhase,
  type BreakerState,
  type CooldownReason,
  DEFAULT_FAILURE_THRESHOLD,
  HEALTHY,
  phase,
  recordFailure,
  recordSuccess,
} from "./breaker"
export {
  DEFAULT_AUTH_FAILURE_COOLDOWN_MS,
  DEFAULT_AUTH_FAILURE_MAX_COOLDOWN_MS,
  lengthenRefusal,
  refusalStands,
} from "./credential-rejection"
export {
  DEFAULT_MAX_IN_PLACE_RETRIES,
  type FailoverDecision,
  type FailoverOptions,
  type FailoverProgress,
  type FailoverStopReason,
  maxAttempts,
  NO_ATTEMPTS,
  planNextAttempt,
  REQUEST_WALL_AFTER,
} from "./failover"
export {
  type InPlaceReason,
  inPlaceReason,
  noteGateFull,
  noteModelThrottle,
  noteOverload,
  noteProviderScoped,
  noteRequestAttributable,
  recordAttempt,
} from "./failover-progress"
export {
  type AttemptFailure,
  classifyStatus,
  type FailureKind,
  isGateFull,
  isRetryable,
  isUnstartedVerdict,
  RETRYABLE_FAILURE_KINDS,
} from "./failure-kind"
export {
  type CandidateVerdict,
  evaluateCandidate,
  type FilterResult,
  filterCandidates,
} from "./filter"
export { servesNamedModel } from "./free-tail"
export { rendezvousRank, rendezvousScore, scoreWithSeed, sessionSeed } from "./hash"
export {
  DEFAULT_HUNG_MODEL_AFTER_MS,
  DEFAULT_HUNG_MODEL_HOLD_MS,
  DEFAULT_HUNG_MODEL_MAX_HOLD_MS,
  forgiveHung,
  type HungModel,
  type HungModelOptions,
  hungHold,
  isHung,
  strikeHung,
  type UnansweredAttempt,
} from "./hung-model"
export {
  advertisedModels,
  type ModelRefusal,
  type ModelRemoval,
  type ModelResolution,
  resolveModel,
  routingVariantBase,
} from "./model"
export { inModelFamily, type ModelFamily } from "./model-family"
export {
  DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS,
  type NoCandidatesInput,
  noCandidatesError,
  reconnectDetail,
} from "./no-candidates"
export { poolNames } from "./no-candidates-wording"
export {
  DEFAULT_KEY_CAP_NEAR_UTILIZATION,
  keyCapResetFor,
  spentPlanReset,
  verifiedKeyCapReset,
  withPlanReset,
} from "./plan-reset"
export {
  leastUsed,
  POLICIES,
  type Policy,
  type PolicyInput,
  type PolicyOptions,
  type PolicyOutput,
  priorityFailover,
  quotaAware,
  roundRobin,
  runPolicy,
  sticky,
  weighted,
} from "./policies"
export {
  continuousHeadroom,
  DEFAULT_QUOTA_SPENT_THRESHOLD,
  findSpentWindow,
  isWindowSpent,
  mergeQuotaWindows,
  windowCoversModel,
} from "./quota"
export { retiredEvidence, toQuotaEvidence } from "./quota-evidence"
export type {
  BindingDecision,
  BindingInvalidationReason,
  FilterReason,
  GroupDecision,
  PolicyNote,
  RecoverableFilterReason,
  RejectedCandidate,
  ScopeDiagnostics,
  SelectionDecision,
  SelectionFailure,
  SelectionResult,
  SelectionSuccess,
} from "./result"
export { isRecoverableFilterReason, RECOVERABLE_FILTER_REASONS } from "./result"
export { resolveScope, type ScopeResolution } from "./scope"
export { selectAccounts } from "./select"
export type {
  AccountHealth,
  AccountSnapshot,
  BoundCooldownBehavior,
  Candidate,
  KeyScopeSnapshot,
  LeastUsedMeasure,
  LimiterReading,
  PoolMembership,
  PoolSnapshot,
  RecoverySnapshot,
  RoutingSnapshot,
  ScopedAccount,
  ScopeGroup,
  SelectionOptions,
  SelectionRequest,
  SessionBinding,
} from "./types"
