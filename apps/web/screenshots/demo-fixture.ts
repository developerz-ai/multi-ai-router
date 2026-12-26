import type { ProviderId } from "@multi-ai-router/core"
import type { SettingsView } from "../src/lib/api/settings"
import type {
  AccountView,
  ProviderDescriptor,
  ProviderListResponse,
  QuotaWindowView,
  SessionView,
  SubscriptionCredentialView,
} from "../src/lib/api/types"
import { DAY, HOUR, iso, MINUTE } from "./demo-time"

export { keys, pools } from "./demo-keys-pools"

// The demo fleet the README screenshots are taken against. EVERYTHING HERE IS FAKE: no label,
// owner, prefix or figure belongs to a real deployment, no base URL is reachable, and no
// credential exists anywhere — the console never receives one, and this file never invents one.
//
// The fleet is shaped to show the product, not to stress layout (that is `ui-geometry/`): six
// Claude subscriptions side by side (pooling is the normal case), each in a different state the
// console has to explain — serving, cooling with a countdown, an estimated reset, a login due soon,
// out of credit, logged out — plus a ChatGPT plan and three metered API keys.

/** `GET /auth/session` — already signed in, so the shell never redirects to /login. */
export const session: SessionView = {
  username: "ops@example.com",
  csrfToken: "demo-csrf-token",
  issuedAt: iso(-HOUR),
  expiresAt: iso(DAY),
}

/** Read-only settings and the version shown in the console footer. */
export const settings: SettingsView = {
  claudeTransport: { fastMode: true, fastOnly: false, profile: "verified" },
  version: "0.0.0-demo",
  retention: {
    usageDays: 90,
    auditDays: 90,
    sessionsHours: 24,
    revokedKeysDays: 30,
    oauthStateMinutes: 10,
  },
  logLevel: "info",
  janitorIntervalMinutes: 15,
  prices: { shippedAsOf: "2026-11-01", shipped: [], overrides: [] },
  publicUrl: "https://router.example.com",
  usageReport: { discordWebhookConfigured: false, lastDeliveredAt: null },
}

const descriptor = (
  id: ProviderId,
  over: Partial<ProviderDescriptor> = {},
): ProviderDescriptor => ({
  id,
  transport: "http",
  authKind: "api-key",
  nativeDialect: "openai-chat",
  supportedDialects: ["anthropic", "openai-chat", "openai-responses"],
  requiresBaseUrl: false,
  requiresConfigDir: false,
  defaultBilling: "metered",
  billingFixed: false,
  connectFlow: null,
  deviceSignIn: false,
  creatable: true,
  reason: null,
  ...over,
})

/** `GET /providers` — the five kinds the demo fleet uses. */
export const providers: ProviderListResponse = {
  providers: [
    descriptor("anthropic-oauth", {
      transport: "agent-sdk",
      authKind: "oauth",
      nativeDialect: "anthropic",
      requiresConfigDir: true,
      defaultBilling: "subscription",
      billingFixed: true,
      connectFlow: "claude-cli",
    }),
    descriptor("openai-oauth", {
      authKind: "oauth",
      nativeDialect: "openai-responses",
      defaultBilling: "subscription",
      billingFixed: true,
      connectFlow: "oauth",
    }),
    descriptor("anthropic-api", { nativeDialect: "anthropic" }),
    descriptor("openai-api"),
    descriptor("openrouter"),
  ],
}

export const account = (
  over: Partial<AccountView> & Pick<AccountView, "id" | "label" | "provider">,
): AccountView => ({
  status: "active",
  hasCredential: true,
  configDir: null,
  baseUrl: null,
  dialect: null,
  modelAliases: null,
  supportedModels: null,
  windowTokenLimits: null,
  weight: 1,
  priority: 1,
  billing: "metered",
  tokenExpiresAt: null,
  lastUsedAt: iso(-4 * MINUTE),
  createdAt: iso(-120 * DAY),
  updatedAt: iso(-3 * DAY),
  ...over,
})

export const quota = (
  kind: QuotaWindowView["window"],
  utilization: number,
  resetsInMs: number,
  over: Partial<QuotaWindowView> = {},
): QuotaWindowView => ({
  window: kind,
  utilization,
  utilizationSource: "continuous",
  resetsAt: iso(resetsInMs),
  resetSource: "provider-reported",
  lastCheckedAt: iso(-2 * MINUTE),
  spent: utilization >= 1,
  tokensUsed: null,
  tokenLimit: null,
  ...over,
})

export const login = (renewsInDays: number, over: Partial<SubscriptionCredentialView> = {}) => ({
  expiresAt: iso(renewsInDays * DAY),
  subscriptionType: "max",
  rateLimitTier: "default_claude_max_20x",
  present: true,
  accessTokenExpiresAt: iso(5 * HOUR),
  lastLoginAt: iso((renewsInDays - 30) * DAY),
  renewsAt: iso(renewsInDays * DAY),
  renewsAtSource: "reported" as const,
  daysUntilRenewal: renewsInDays,
  renewalRequiredSoon: renewsInDays <= 7,
  renewalWarnDays: 7,
  ...over,
})

/** One Claude Max subscription: a login, its windows, and whatever the router observed. */
export const claude = (
  n: number,
  windows: readonly QuotaWindowView[],
  over: Partial<AccountView> = {},
): AccountView =>
  account({
    id: `demo-claude-${n}`,
    label: `claude-max-${n}`,
    provider: "anthropic-oauth",
    billing: "subscription",
    dialect: "anthropic",
    configDir: `/data/claude/demo-${n}`,
    hasCredential: false,
    priority: n,
    credential: login(18 + n * 2),
    availability: {
      configuredStatus: "active",
      resetsAt: null,
      resetSource: "unknown",
      lastCheckedAt: iso(-2 * MINUTE),
      consecutiveFailures: 0,
      inFlight: n % 3,
      quotaWindows: windows,
    },
    ...over,
  })

export const cooling = (resetsInMs: number) => ({
  configuredStatus: "active" as const,
  resetsAt: iso(resetsInMs),
  resetSource: "provider-reported" as const,
  lastCheckedAt: iso(-MINUTE),
  consecutiveFailures: 1,
  inFlight: 0,
})

/** A spent five-hour window: the reason claude-max-3 is cooling, and when it comes back. */
const COOLING_WINDOWS = [
  quota("five_hour", 1, 47 * MINUTE),
  quota("seven_day", 0.66, 4 * DAY + 9 * HOUR),
]

/** `GET /accounts`. */
export const accounts: readonly AccountView[] = [
  claude(1, [
    quota("five_hour", 0.34, 3 * HOUR + 12 * MINUTE),
    quota("seven_day", 0.58, 2 * DAY + 5 * HOUR),
  ]),
  claude(2, [
    quota("five_hour", 0.81, HOUR + 5 * MINUTE),
    quota("seven_day", 0.72, 3 * DAY + 2 * HOUR),
  ]),
  claude(3, COOLING_WINDOWS, {
    status: "cooling_down",
    availability: { ...cooling(47 * MINUTE), quotaWindows: COOLING_WINDOWS },
  }),
  claude(
    4,
    [
      quota("five_hour", 0.12, 4 * HOUR + 30 * MINUTE),
      quota("seven_day", 0.44, 5 * DAY + 6 * HOUR, { resetSource: "estimated" }),
    ],
    { credential: login(4) },
  ),
  // Out of extra-usage credit: waiting on a person with a card, so no countdown anywhere.
  claude(5, [quota("five_hour", 0.27, 2 * HOUR), quota("seven_day", 0.39, 6 * DAY)], {
    status: "exhausted",
    lastUsedAt: iso(-5 * HOUR),
  }),
  claude(6, [quota("five_hour", 0.05, 4 * HOUR + 50 * MINUTE)], {
    label: "claude-pro-6",
    credential: login(0, {
      subscriptionType: "pro",
      rateLimitTier: "default_claude_pro",
      present: false,
      renewsAt: iso(-2 * DAY),
      daysUntilRenewal: -2,
      renewalRequiredSoon: true,
    }),
    status: "needs_reauth",
    lastUsedAt: iso(-2 * DAY),
  }),
  account({
    id: "demo-chatgpt-1",
    label: "chatgpt-pro-1",
    provider: "openai-oauth",
    billing: "subscription",
    dialect: "openai-responses",
    availability: {
      configuredStatus: "active",
      resetsAt: null,
      resetSource: "unknown",
      lastCheckedAt: iso(-3 * MINUTE),
      consecutiveFailures: 0,
      inFlight: 1,
      quotaWindows: [
        quota("five_hour", 0.46, 2 * HOUR + 40 * MINUTE),
        quota("seven_day", 0.31, 5 * DAY, { resetSource: "estimated" }),
      ],
    },
  }),
  account({
    id: "demo-anthropic-api",
    label: "anthropic-api-team",
    provider: "anthropic-api",
    dialect: "anthropic",
    baseUrl: "https://api.anthropic.example",
    priority: 7,
  }),
  account({
    id: "demo-openai-api",
    label: "openai-api-team",
    provider: "openai-api",
    dialect: "openai-chat",
    baseUrl: "https://api.openai.example",
    priority: 8,
  }),
  account({
    id: "demo-openrouter",
    label: "openrouter-bulk",
    provider: "openrouter",
    dialect: "openai-chat",
    baseUrl: "https://openrouter.example",
    priority: 9,
    lastUsedAt: iso(-22 * MINUTE),
  }),
]
