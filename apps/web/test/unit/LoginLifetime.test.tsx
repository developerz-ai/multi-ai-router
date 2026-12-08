import { describe, expect, test } from "bun:test"
import type { JSX } from "@solidjs/web"
import { render } from "solid-js/web"
import { loginFact } from "../../src/lib/account-card"
import type { AccountView, SubscriptionCredentialView } from "../../src/lib/api/types"
import { LoginLifetimeSummary } from "../../src/routes/accounts/LoginLifetimeSummary"

/**
 * The console's login-lifetime surfaces: the card footer and the account dialog say "login renews in
 * N days (reported|estimated)", the banner names the server's warn window, and "Reconnect expiring"
 * hands exactly the expiring accounts to the one guided reconnect sequence.
 */

const NOW = Date.parse("2026-10-04T12:00:00.000Z")
const DAY = 86_400_000

function credential(overrides: Partial<SubscriptionCredentialView>): SubscriptionCredentialView {
  return {
    expiresAt: null,
    subscriptionType: "max",
    rateLimitTier: "default_claude_max_20x",
    present: true,
    accessTokenExpiresAt: "2026-10-04T18:00:00.000Z",
    lastLoginAt: "2026-09-07T10:00:00.000Z",
    renewsAt: null,
    renewsAtSource: "unknown",
    daysUntilRenewal: null,
    renewalRequiredSoon: false,
    renewalWarnDays: 5,
    ...overrides,
  }
}

function sub(id: string, cred: SubscriptionCredentialView | null): AccountView {
  return {
    id,
    label: `claude ${id}`,
    provider: "anthropic-oauth",
    status: "active",
    hasCredential: false,
    configDir: `/data/claude/${id}`,
    baseUrl: null,
    dialect: "anthropic",
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 100,
    priority: 0,
    billing: "subscription",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    credential: cred,
  }
}

const ESTIMATED = sub(
  "est",
  credential({
    renewsAt: new Date(NOW + 3 * DAY + 3_600_000).toISOString(),
    renewsAtSource: "estimated",
    daysUntilRenewal: 3,
    renewalRequiredSoon: true,
  }),
)
const REPORTED = sub(
  "rep",
  credential({
    expiresAt: new Date(NOW + 20 * DAY).toISOString(),
    renewsAt: new Date(NOW + 20 * DAY).toISOString(),
    renewsAtSource: "reported",
    daysUntilRenewal: 20,
  }),
)

function mount(view: () => JSX.Element, run: (container: HTMLElement) => void): void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(view, container)
  try {
    run(container)
  } finally {
    dispose()
    container.remove()
  }
}

describe("login lifetime in the console", () => {
  test("the card footer says how long the login has and how the router knows", () => {
    const estimated = loginFact(ESTIMATED, NOW)
    expect(estimated?.text).toBe("login 3d 1h (estimated)")
    expect(estimated?.title).toContain("Login renews in 3 days (estimated)")
    expect(loginFact(REPORTED, NOW)?.title).toContain("Login renews in 20 days (reported)")
  })

  test("an exhausted card prints the login date, never a countdown", () => {
    const fact = loginFact({ ...REPORTED, status: "exhausted" }, NOW)
    expect(fact?.text.startsWith("login until ")).toBe(true)
    expect(fact?.text).not.toMatch(/\d+[dhm]\b/)
  })

  test("the account dialog spells out both clocks", () => {
    mount(
      () => <LoginLifetimeSummary account={ESTIMATED} nowMs={NOW} />,
      (container) => {
        expect(container.textContent).toContain("Login renews in 3 days (estimated)")
        expect(container.textContent).toContain("Last interactive login")
        expect(container.textContent).toContain("Access token refreshes")
      },
    )
  })
})
