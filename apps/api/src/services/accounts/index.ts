/**
 * The accounts service's public surface. The transport layer imports from here;
 * nothing outside this directory reaches into a file inside it.
 */

export type { AutoAddInput, ModelAutoAdder } from "./auto-add-models"
export { createModelAutoAdder, planAutoAdd } from "./auto-add-models"
export type { AccountAvailability, AvailabilityDeps, QuotaWindowView } from "./availability"
export { withAvailability } from "./availability"
export type { AccountBalanceView, BalanceViewDeps } from "./balance-view"
export { toBalanceView, withBalance } from "./balance-view"
export type {
  AuthorizedCode,
  ClaudeCliFromEnvDeps,
  ClaudeCliStack,
  ClaudeConnectCancelled,
  ClaudeConnectCompleted,
  ClaudeConnectDeps,
  ClaudeConnectMode,
  ClaudeConnectService,
  ClaudeConnectStarted,
  ConnectCancelled,
  ConnectCompleted,
  ConnectFromEnvDeps,
  ConnectMode,
  ConnectService,
  ConnectServiceDeps,
  ConnectStarted,
  DeviceConnectService,
  DeviceConnectStarted,
  DeviceConnectStatus,
  OAuthCallbackQuery,
  OAuthCapture,
  OAuthConnectCancelled,
  OAuthConnectCompleted,
  OAuthConnectDeps,
  OAuthConnectService,
  OAuthConnectStarted,
  OAuthExchangeDeps,
  PresentedCode,
} from "./connect"
export {
  claudeCliFromEnv,
  completeAuthorization,
  connectFromEnv,
  createClaudeConnectService,
  createConnectService,
  createDeviceConnectService,
  createOAuthConnectService,
  OAUTH_CALLBACK_PATH,
  parseAuthorizationPaste,
} from "./connect"
export type { CredentialMetadataDeps, CredentialParkDeps } from "./credential"
export { createCredentialPark, withCredentialMetadata } from "./credential"
export type {
  DiscoverModelsResult,
  DiscoverModelsService,
  DiscoverModelsServiceDeps,
} from "./discover-models"
export { createDiscoverModelsService } from "./discover-models"
export type {
  EgressOverview,
  EgressProxyService,
  EgressSweepInput,
  EgressSweepResult,
  ProxyCheck,
} from "./egress"
export {
  createEgressProxyService,
  replaceModeBody,
  setEgressProxyBody,
  testEgressProxyBody,
} from "./egress"
export { type LiveHealthDeps, liveHealthCheck } from "./live-health"
export type { AccountModelsService, SupportedModelsView } from "./models-service"
export { createAccountModelsService } from "./models-service"
export type { ProviderConnectFlow, ProviderDescriptor, ProviderTransport } from "./providers"
export { describeProvider, describeProviders } from "./providers"
export type { RecheckResult, RecheckService, RecheckServiceDeps } from "./recheck"
export { createRecheckService } from "./recheck"
export type { AccountRecoveryView } from "./recovery-view"
export type {
  CredentialRefreshConfig,
  CredentialRefresher,
  CredentialRefresherDeps,
  RefreshExchangeDeps,
  RefresherFromEnvDeps,
  RefreshFailure,
  RefreshOutcome,
  RefreshStatusDeps,
  RefreshTiming,
  StoredOAuthCredential,
} from "./refresh"
export {
  createCredentialRefresher,
  MAX_TIMER_MS,
  parkedRefreshLogger,
  parkForReauth,
  readStoredOAuth,
  refreshCredential,
  refreshDueAt,
  refreshErrorLogger,
  refresherFromEnv,
  retryDelayMs,
  timerDelayMs,
  writeStoredOAuth,
} from "./refresh"
export type { AccountShape } from "./rules"
export { checkAccountShape, resolveBilling } from "./rules"
export type {
  AccountListQuery,
  CompleteConnectBody,
  CreateAccountBody,
  EditSupportedModelsBody,
  ReplaceSupportedModelsBody,
  TestNowBody,
  UpdateAccountBody,
} from "./schemas"
export {
  accountListQuery,
  completeConnectBody,
  createAccountBody,
  editSupportedModelsBody,
  replaceSupportedModelsBody,
  testNowBody,
  updateAccountBody,
} from "./schemas"
export type { AccountsService, AccountsServiceDeps } from "./service"
export { createAccountsService } from "./service"
export type {
  SupportedModelsChange,
  SupportedModelsEdit,
  SupportedModelsRefusal,
} from "./supported-models"
export { extensionOf, planSupportedModelsEdit } from "./supported-models"
export type {
  SupportedModelsSource,
  SupportedModelsWrite,
  SupportedModelsWriter,
  SupportedModelsWriterDeps,
} from "./supported-models-writer"
export { createSupportedModelsWriter } from "./supported-models-writer"
export type { TestNowResult, TestNowService, TestNowServiceDeps } from "./test-now"
export { createTestNowService } from "./test-now"
export type { AccountCredentialView, AccountView } from "./view"
export { toAccountView } from "./view"
