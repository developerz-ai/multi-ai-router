import type { QuotaWindowKind, ResetSource } from "@multi-ai-router/core"
import type { AccountView, QuotaWindowView } from "../../src/lib/api/types"

/** A fleet for the Overview's pure functions: accounts and their quota windows, by hand. */

/** Wed 2026-07-29 08:38 UTC — the fixed "now" every Overview test reads against. */
export const NOW = Date.parse("2026-07-29T08:38:00.000Z")
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

let sequence = 0

export function fleetAccount(overrides: Partial<AccountView> = {}): AccountView {
  sequence += 1
  return {
    id: `acct-${sequence}`,
    label: `account-${sequence}`,
    provider: "anthropic-oauth",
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
    billing: "subscription",
    tokenExpiresAt: null,
    credential: null,
    lastUsedAt: null,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  }
}

/** An account whose availability carries these windows (and, when cooling, its own reset). */
export function withWindows(
  overrides: Partial<AccountView>,
  windows: readonly QuotaWindowView[],
  resetsAtMs: number | null = null,
  resetSource: ResetSource = "provider-reported",
): AccountView {
  return fleetAccount({
    ...overrides,
    availability: {
      configuredStatus: "active",
      resetsAt: resetsAtMs === null ? null : new Date(resetsAtMs).toISOString(),
      resetSource: resetsAtMs === null ? "unknown" : resetSource,
      lastCheckedAt: null,
      consecutiveFailures: 0,
      inFlight: 0,
      quotaWindows: windows,
    },
  })
}

export function window(
  kind: QuotaWindowKind,
  utilization: number | null,
  resetsAtMs: number | null,
  options: { readonly spent?: boolean; readonly resetSource?: ResetSource } = {},
): QuotaWindowView {
  return {
    window: kind,
    utilization,
    utilizationSource: "provider-reported",
    resetsAt: resetsAtMs === null ? null : new Date(resetsAtMs).toISOString(),
    resetSource: resetsAtMs === null ? "unknown" : (options.resetSource ?? "provider-reported"),
    lastCheckedAt: new Date(NOW).toISOString(),
    spent: options.spent ?? false,
    tokensUsed: null,
    tokenLimit: null,
  }
}
