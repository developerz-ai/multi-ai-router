/**
 * `@multi-ai-router/core` — the shared types, errors, and Zod schemas every other package builds
 * on. It imports nothing from the apps and has no runtime dependency on the server.
 *
 * This barrel is the package's entire public API; `./browser` repeats the few values the console
 * needs, without Zod. Callers import from one of the two, never from a path inside `src/`.
 */

export { describeError } from "./describe-error"
export {
  AccountBilling,
  AccountStatus,
  BILLING_SPEND_ORDER,
  DEFAULT_ACCOUNT_BILLING,
  isStandingBlock,
  QUOTA_WINDOW_SPAN_MS,
  QuotaWindowKind,
  QuotaWindowState,
  ResetSource,
  UtilizationSource,
  WindowTokenLimits,
} from "./domain/account"
export type { ContextTable, ContextWindow, ModelDescriptor } from "./domain/catalog"
export {
  CLAUDE_SUBSCRIPTION_ALIASES,
  CLAUDE_SUBSCRIPTION_MODELS,
  ModelContextSource,
  ModelListingSource,
  ModelReasoning,
} from "./domain/catalog"
export {
  DEFAULT_OPENAI_CHAT_CEILING,
  Dialect,
  EgressMode,
  OpenAiChatCeiling,
} from "./domain/dialect"
export {
  KEY_LABEL_SLUG,
  KEY_LABEL_SLUG_HTML_PATTERN,
  KeyOwnerKind,
  KeyScope,
} from "./domain/key"
export { AuthKind, ProviderId } from "./domain/provider"
export {
  ProviderPreferences,
  type ProviderPriceCeiling,
  ProviderQuantization,
} from "./domain/provider-preferences"
export {
  DEFAULT_ACCOUNT_PRIORITY,
  DEFAULT_ACCOUNT_WEIGHT,
  DEFAULT_ROUTING_POLICY,
  RoutingPolicy,
} from "./domain/routing"
export {
  isSuccessOutcome,
  USAGE_OUTCOME_SUCCESS,
  UsageFault,
  UsageOutcome,
  usageOutcomeFault,
  usageOutcomeForErrorCode,
} from "./domain/usage"
export { UsageReportDeliveryStatus } from "./domain/usage-report"
export { LeaseReportState, VendAccountState, VendProfile } from "./domain/vend"
export type {
  AdminAuthInit,
  KeyRevokedInit,
  NoHealthyAccountInit,
  NoHealthyAccountWall,
  QuotaExhaustedInit,
  RefusedKey,
  RetryableInit,
  RouterErrorCode,
} from "./errors"
export {
  AccountAtCapacityError,
  AdminAuthError,
  CredentialDecryptError,
  CreditsExhaustedError,
  CsrfTokenError,
  InvalidRequestError,
  isRouterError,
  KeyRateLimitedError,
  KeyRevokedError,
  KeyVerificationUnavailableError,
  LeaseAccountUnavailableError,
  LeaseExpiredError,
  LeaseNotFoundError,
  ModelNotFoundError,
  NoHealthyAccountError,
  PoolNotFoundError,
  PriceCeilingExceededError,
  QuotaExhaustedError,
  RequestTooLargeError,
  RetryableRouterError,
  ROUTER_ERROR_CODES,
  RouterError,
  ScopeViolationError,
  TranslationError,
  UnsupportedContentEncodingError,
  UpstreamAuthError,
  UpstreamOverloadedError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
} from "./errors"
export {
  generateRouterKey,
  isRouterKey,
  ROUTER_KEY_DISPLAY_PREFIX_LENGTH,
  ROUTER_KEY_DISPLAY_RANDOM_LENGTH,
  ROUTER_KEY_LENGTH,
  ROUTER_KEY_PATTERN,
  ROUTER_KEY_PREFIX,
  ROUTER_KEY_RANDOM_LENGTH,
  routerKeyDisplayPrefix,
} from "./ids"
export { isIsoDateTime } from "./iso-datetime"
export { isoDatetimeSchema } from "./iso-datetime-schema"
export { ownEntry } from "./own-entry"
export { CONSOLE_POLICY, pageHeaders } from "./page-headers"
export { DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS, latestResetDeadline } from "./reset-deadline"
export { scrubCredentials } from "./scrub-credentials"
export { UNKNOWN_REVISION, VERSION } from "./version"
export type {
  ReconnectAccount,
  RouterErrorDetail,
  RouterErrorInit,
  WalledAccount,
} from "./wall"
export {
  defaultWallScope,
  isRetryableWall,
  WALL_SCOPES,
  WALLS,
  type Wall,
  type WallScope,
  wallOf,
  wallOfError,
} from "./wall"
