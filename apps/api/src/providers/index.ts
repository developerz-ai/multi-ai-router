/**
 * The provider layer's public surface. Callers (routing, transport, the admin plane) import from
 * here; nothing outside this directory reaches into a driver file.
 */

export type { AnthropicAuthForm } from "./auth-headers"
export { ANTHROPIC_OAUTH_BETA, ANTHROPIC_VERSION } from "./auth-headers"
export type { BalanceAmount, ProviderBalanceRead } from "./balance-read"
export { isPermittedTool, PERMITTED_TOOLS, toolDenial } from "./claude-sdk/allowlist"
export type { CliProbeOptions } from "./claude-sdk/cli-probe"
export { createCliProbe } from "./claude-sdk/cli-probe"
export type { SdkConcurrency, SdkConcurrencyLimits, SdkSlot } from "./claude-sdk/concurrency"
export { createSdkConcurrency } from "./claude-sdk/concurrency"
export {
  ALWAYS_FRESH,
  CLI_REFRESH_LEAD_MS,
  type CredentialFreshness,
  createCredentialFreshness,
} from "./claude-sdk/credential-freshness"
export type {
  CredentialMetadata,
  CredentialMetadataReader,
} from "./claude-sdk/credential-metadata"
export {
  createCredentialMetadataReader,
  UNKNOWN_CREDENTIAL_METADATA,
} from "./claude-sdk/credential-metadata"
export type { ClaudeSdkDriver, SdkAccount } from "./claude-sdk/driver"
export { claudeSdkDriver } from "./claude-sdk/driver"
export type { SubprocessEnvOptions } from "./claude-sdk/env"
export {
  CLAUDE_CONFIG_DIR_VAR,
  STRIPPED_ENV_NAMES,
  STRIPPED_ENV_PREFIXES,
  subprocessEnv,
} from "./claude-sdk/env"
export type { SdkFailure, SdkFailureText } from "./claude-sdk/errors"
export {
  classifySdkFailure,
  isSdkAbortEcho,
  readSdkFailure,
  STDERR_TAIL_LIMIT,
} from "./claude-sdk/errors"
export {
  createSdkWaitBudget,
  type SdkGateClocks,
  type SdkGateHalf,
  type SdkGateTimer,
  SdkGateWaitExpiredError,
  type SdkWaitBudget,
} from "./claude-sdk/gate-wait"
export type {
  IdleQuery,
  IdleQueryFn,
  IdleQueryHandle,
  OpenIdleQueryInput,
} from "./claude-sdk/idle-query"
export {
  IdleQueryColdCredentialError,
  IdleQueryTimeoutError,
  openIdleQuery,
  rejectOnAbort,
} from "./claude-sdk/idle-query"
export type {
  SdkInvocation,
  SdkInvoker,
  SdkRefusalEvidence,
  SdkSessionReport,
  SdkTransportReport,
  SdkTruncatedTurn,
} from "./claude-sdk/invoke"
export type { SdkInvokerDeps, SdkQueryFn, SdkQueryStream } from "./claude-sdk/invoker"
export { createSdkInvoker } from "./claude-sdk/invoker"
export type {
  SdkModelInfo,
  SdkModelLister,
  SdkModelListerOptions,
  SdkModelListInput,
  SdkModelListing,
  SdkModelListUnavailable,
} from "./claude-sdk/model-list"
export { createSdkModelLister } from "./claude-sdk/model-list"
export type { QueryLaunch, QueryLaunchInput } from "./claude-sdk/options"
export { createQueryLaunch, MAX_TURNS } from "./claude-sdk/options"
export type {
  PromptBlock,
  PromptDocumentSource,
  PromptImageSource,
  PromptInput,
} from "./claude-sdk/prompt"
export { buildSdkPrompt } from "./claude-sdk/prompt"
export type {
  SdkGaugeWindow,
  SdkQuotaSnapshot,
  SdkQuotaStore,
  SdkRateLimitReading,
  SdkRateLimitStatus,
  SdkUsageGaugeReading,
} from "./claude-sdk/quota"
export {
  createSdkQuotaStore,
  readSdkRateLimitInfo,
  readSdkUsageGauge,
  SDK_DEFAULT_BUCKET,
} from "./claude-sdk/quota"
export type {
  ClientFrame,
  Completion,
  Envelope,
  IdleGuard,
  SdkRenderInput,
  SdkRenderObserver,
  StreamPacing,
  Ticker,
  TruncatedTurn,
} from "./claude-sdk/render"
export {
  createEnvelope,
  createIdleGuard,
  DEFAULT_STREAM_PACING,
  renderSdkResponse,
  systemTicker,
} from "./claude-sdk/render"
export type { SdkRequest, SdkRequestMessage, SdkRequestRole } from "./claude-sdk/request"
export { readSdkRequest } from "./claude-sdk/request"
export type {
  CliAttempt,
  CliProbe,
  CliRejection,
  CliResolution,
  CliSource,
  FileFacts,
} from "./claude-sdk/resolve-cli"
export { resolveClaudeCli } from "./claude-sdk/resolve-cli"
export type {
  ConversationView,
  FingerprintSeed,
  FreshReason,
  LineageClass,
  LineageMessage,
  LineageOverlap,
  ResolveLineageInput,
  ResolveTurnInput,
  SessionCache,
  SessionCacheOptions,
  SessionClaimLock,
  SessionClaimRefusal,
  SessionEntry,
  SessionPlan,
  SessionStore,
  SessionStoreDeps,
  SessionTurn,
  StoredBinding,
} from "./claude-sdk/session"
export {
  carriedPlan,
  classifyLineage,
  createSessionCache,
  createSessionStore,
  DEFAULT_SESSION_CACHE_MAX_ENTRIES,
  DEFAULT_SESSION_CACHE_NEGATIVE_TTL_MS,
  DEFAULT_SESSION_CACHE_TTL_MS,
  FIRST_USER_TEXT_LIMIT,
  hashMessages,
  readConversation,
  resolveLineage,
  scopedKey,
  sessionFingerprint,
} from "./claude-sdk/session"
export type {
  SdkProbeQueryFn,
  SdkTestProbe,
  SdkTestProbeInput,
  SdkTestProbeOptions,
} from "./claude-sdk/test-probe"
export { createSdkTestProbe } from "./claude-sdk/test-probe"
export type {
  CapturedToolCall,
  DeclaredTool,
  EarlyStop,
  EarlyStopInput,
  EmittedToolCall,
  Passthrough,
  PassthroughInput,
  PassthroughTool,
  ToolInputRepair,
  ToolIntegrity,
  ToolRewrite,
  ToolRewriter,
  ToolSchema,
} from "./claude-sdk/tools"
export {
  createEarlyStop,
  createPassthrough,
  createPassthroughServer,
  createToolRewriter,
  DEFER_LOADING_THRESHOLD,
  DENY_HOLD_TIMEOUT_SECONDS,
  MAX_BUFFERED_TOOL_INPUT,
  PASSTHROUGH_SERVER_NAME,
  passthroughToolDefinition,
  qualifyToolName,
  readDeclaredTools,
  readToolList,
  readToolSchema,
  repairToolInput,
  TOOL_SEARCH,
  unprefixToolName,
} from "./claude-sdk/tools"
export type { HeldPrompt, TurnObserver } from "./claude-sdk/turn-lifecycle"
export { holdPrompt, observeTurn } from "./claude-sdk/turn-lifecycle"
export type {
  SdkUsageGauge,
  SdkUsageGaugeDeps,
  SdkUsageGaugeObservation,
  SdkUsageGaugeSource,
} from "./claude-sdk/usage-gauge"
export { createSdkUsageGauge } from "./claude-sdk/usage-gauge"
export type {
  SdkUsageGaugeProbe,
  SdkUsageGaugeProbeOptions,
  SdkUsageGaugeProbeOutcome,
} from "./claude-sdk/usage-gauge-probe"
export { createSdkUsageGaugeProbe } from "./claude-sdk/usage-gauge-probe"
export type { DevicePollResult, DeviceUserCode, ProviderDeviceFlow } from "./device-flow"
export type { HttpDriverConfig, ProviderSurface } from "./driver"
export { createHttpDriver } from "./driver"
export type { VendPreset } from "./drivers/generic-key"
export type { OpenAiOAuthTokens } from "./drivers/openai-oauth"
export {
  CHATGPT_ACCOUNT_ID_HEADER,
  CHATGPT_CODEX_BASE_URL,
  CODEX_ORIGINATOR_HEADER,
  CODEX_RESPONSES_EGRESS,
  chatGptAccountId,
  OPENAI_AUTH_CLAIM,
  OPENAI_CODEX_ORIGINATOR,
  OPENAI_OAUTH_AUTHORIZE_URL,
  OPENAI_OAUTH_CLIENT_ID,
  OPENAI_OAUTH_ISSUER,
  OPENAI_OAUTH_LOOPBACK_REDIRECT_URI,
  OPENAI_OAUTH_REFRESH_SCOPE,
  OPENAI_OAUTH_SCOPE,
  OPENAI_OAUTH_TOKEN_URL,
  openAiOAuthAuthorizeUrl,
  openAiOAuthCodeExchange,
  openAiOAuthDriver,
  openAiOAuthRefresh,
  readOpenAiOAuthTokens,
} from "./drivers/openai-oauth"
export { parseCodexQuotaHeaders } from "./drivers/openai-oauth-quota"
export type { ClassificationRule, ClassifyOptions } from "./failure/classify"
export {
  classifyUpstreamFailure,
  codeRule,
  isRetryableFailureKind,
  messageRule,
  typeRule,
} from "./failure/classify"
export { readErrorFacts } from "./failure/error-body"
export { toRouterError } from "./failure/router-error"
export { mapModelAlias } from "./model-alias"
export type { ListedModel, ProviderModelListing } from "./model-listing"
export type { ProviderQuotaRead } from "./quota-read"
export { parseRateLimitHeaders } from "./rate-limit/parse"
export { accountLevelReading, isModelLevelReading, type ReadingSource } from "./rate-limit/scope"
export type { ProviderSupport } from "./registry"
export {
  HTTP_DRIVERS,
  httpDriver,
  PROVIDER_REGISTRY,
  providerCatalogSweep,
  providerIdleProbeModel,
  providerIsVend,
  providerReportsCost,
  providerRoutingVariants,
  providerShippedPrices,
} from "./registry"
export type {
  DriverAccount,
  FailureClassification,
  OAuthTokenRequest,
  OAuthTokens,
  ProviderCredential,
  ProviderDriver,
  ProviderOAuthFlow,
  RateLimitSignal,
  RateLimitWindow,
  UpstreamErrorFacts,
  UpstreamFailureKind,
  UpstreamResponse,
} from "./types"
export { UPSTREAM_FAILURE_KINDS } from "./types"
