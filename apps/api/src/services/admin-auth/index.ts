/**
 * The admin authentication plane's public surface. Transport imports from here; nothing else
 * reaches inside the directory.
 */

export {
  ADMIN_API_TOKEN_ACTOR,
  ADMIN_API_TOKEN_MIN_LENGTH,
  adminApiTokenMatches,
  adminApiTokenProblem,
  adminApiTokenSession,
  isAdminApiTokenConfigured,
} from "./apiToken"
export { ADMIN_AUTH_DOC, adminAuthBootProblem, isLoopbackUrl } from "./boot"
export { clientIp, UNKNOWN_CLIENT_IP } from "./clientIp"
export {
  type AdminAuthConfig,
  type AdminAuthEnvConfig,
  adminAuthConfigFromEnv,
  DEFAULT_ADMIN_AUTH_CONFIG,
  DEFAULT_ADMIN_AUTH_ENV,
  resolveAdminAuthConfig,
} from "./config"
/**
 * Exported for the data plane's router-key verification, which compares a decrypted key against
 * the presented one under the same rule. One implementation, never a second, weaker copy —
 * docs/reusable-code.md, "Things that must never be duplicated".
 */
export { timingSafeEqualStrings } from "./constantTime"
export {
  firstForwardedProto,
  SESSION_COOKIE_NAME,
  type SessionCookieDeliverability,
  type SessionCookieOptions,
  sessionCookieFullName,
  sessionCookieOptions,
  sessionCookiePrefix,
  sessionCookieWouldBeDiscarded,
} from "./cookies"
export { CSRF_HEADER, isMutatingMethod } from "./csrf"
export {
  createLocalAdminCredentials,
  hashLocalPassword,
  LOCAL_PASSWORD_MAX_LENGTH,
  LOCAL_PASSWORD_MIN_LENGTH,
  type LocalAdminCredentials,
  LocalPasswordPolicyError,
  localPasswordPolicyProblem,
} from "./localCredential"
export { ADMIN_LOGIN_UNAVAILABLE_MESSAGE } from "./login-outcomes"
export {
  createPostgresSessionStore,
  hashSessionId,
  type PostgresSessionStoreDeps,
} from "./postgresSessionStore"
export {
  ADMIN_LOGIN_FAILED_MESSAGE,
  type AdminAuthDeps,
  type AdminAuthMethods,
  type AdminAuthService,
  AdminAuthUnavailableError,
  AdminLoginThrottledError,
  createAdminAuthService,
  LOCAL_ADMIN_USERNAME,
  type LoginCompleteResult,
  type LoginStartResult,
} from "./service"
export {
  type AdminSession,
  createMemorySessionStore,
  type SessionStore,
  sessionExpiryMs,
} from "./sessionStore"
