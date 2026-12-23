import { describe, expect, test } from "bun:test"
import type { AccountView, PoolView, ProviderDescriptor } from "../../src/lib/api/types"
import { describeLoginExpiry } from "../../src/lib/subscription-login"
import {
  credentialHint,
  credentialLabel,
  credentialTone,
  deleteConsequences,
  disableConsequences,
  isLoginLost,
} from "../../src/routes/accounts/account-cells"

const NOW = Date.parse("2026-11-18T12:00:00.000Z")

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    id: "a",
    label: "go-sebastian",
    provider: "opencode-go",
    status: "active",
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 100,
    priority: 0,
    billing: "subscription",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  }
}

const KEY = { connectFlow: null, authKind: "api-key" } as ProviderDescriptor
const OAUTH = { connectFlow: "oauth", authKind: "oauth" } as ProviderDescriptor
const CLAUDE = { connectFlow: "claude-cli", authKind: null } as ProviderDescriptor

function pool(name: string, members: readonly [string, AccountView["status"]][]): PoolView {
  return {
    name,
    members: members.map(([accountId, status]) => ({ accountId, status })),
  } as unknown as PoolView
}

describe("credential pill on a dead login", () => {
  test("a stored token that no longer renews is not a green 'stored'", () => {
    const dead = account({ status: "needs_reauth", provider: "openai-oauth" })
    expect(credentialLabel(dead, OAUTH, NOW)).toBe("login lost")
    expect(credentialTone(dead, OAUTH, NOW)).toBe("warn")
  })

  test("a subscription answers from its login, not from the secret the router never holds", () => {
    const login = { expiresAt: null, subscriptionType: "max", rateLimitTier: null }
    const sub = (present: boolean, status: AccountView["status"] = "active") =>
      account({
        provider: "anthropic-oauth",
        status,
        hasCredential: false,
        credential: { ...login, present },
      })
    expect(credentialLabel(sub(true), CLAUDE, NOW)).toBe("logged in")
    expect(credentialHint(sub(true), CLAUDE, NOW)).toContain("config directory")
    expect(credentialTone(sub(true), CLAUDE, NOW)).toBe("ok")
    expect(credentialLabel(sub(true, "needs_reauth"), CLAUDE, NOW)).toBe("login lost")
    expect(credentialLabel(sub(false), CLAUDE, NOW)).toBe("not connected")
    expect(credentialTone(sub(false), CLAUDE, NOW)).toBe("warn")
  })

  test("a login past its reported expiry is lost, tokens on disk or not, as the row beside it says", () => {
    for (const status of ["active", "disabled"] as const) {
      const expired = account({
        provider: "anthropic-oauth",
        status,
        hasCredential: false,
        credential: {
          present: true,
          expiresAt: new Date(NOW - 60_000).toISOString(),
          subscriptionType: "max",
          rateLimitTier: null,
        },
      })
      expect(describeLoginExpiry(expired, NOW).kind).toBe("expired")
      expect(credentialLabel(expired, CLAUDE, NOW)).toBe("login lost")
      expect(credentialHint(expired, CLAUDE, NOW)).toContain("no longer renews")
      expect(credentialTone(expired, CLAUDE, NOW)).toBe("warn")
      // An operator who switched it off is not asked to log in again.
      expect(isLoginLost(expired, CLAUDE, NOW)).toBe(status === "active")
    }
  })

  test("a healthy stored credential still reads stored", () => {
    expect(credentialLabel(account(), KEY, NOW)).toBe("stored")
    expect(credentialTone(account(), KEY, NOW)).toBe("ok")
  })
})

describe("disableConsequences", () => {
  test("names a pool left with nothing to serve it", () => {
    const lines = disableConsequences(account({ id: "a" }), [
      pool("solo", [["a", "active"]]),
      pool("last-standing", [
        ["a", "active"],
        ["b", "disabled"],
      ]),
    ])
    expect(lines.join(" ")).toContain("solo, last-standing")
    expect(lines.join(" ")).toContain("refused")
  })

  test("says a pool with other members keeps serving", () => {
    const lines = disableConsequences(account({ id: "a" }), [
      pool("team", [
        ["a", "active"],
        ["b", "active"],
      ]),
    ])
    expect(lines.join(" ")).toContain("team")
    expect(lines.join(" ")).not.toContain("refused")
  })

  test("leaves out a pool this account is not in", () => {
    const lines = disableConsequences(account({ id: "a" }), [pool("other", [["b", "active"]])])
    expect(lines.join(" ")).not.toContain("other")
  })

  test("always says how to undo it", () => {
    expect(disableConsequences(account(), []).join(" ")).toContain("Enable")
  })
})

describe("deleteConsequences", () => {
  test("names each pool it leaves and the member count that pool drops to", () => {
    const lines = deleteConsequences(account({ id: "a", label: "max-1" }), [
      pool("claude-max", [
        ["a", "active"],
        ["b", "active"],
        ["c", "active"],
      ]),
      pool("other", [["b", "active"]]),
    ])
    expect(lines.join(" ")).toContain('"max-1" leaves claude-max (drops to 2 of 3 members)')
    expect(lines.join(" ")).not.toContain("other")
  })

  test("says so when it is in no pool", () => {
    expect(deleteConsequences(account(), [])[0]).toContain("is in no pool")
  })
})

describe("consequences while pool membership is unknown", () => {
  test("delete never claims 'in no pool' before the pools have loaded", () => {
    const lines = deleteConsequences(account(), "loading").join(" ")
    expect(lines).not.toContain("in no pool")
    expect(lines).toContain("Reading pool membership")
  })

  test("a failed pools read says the pools are not named, not that there are none", () => {
    const lines = deleteConsequences(account(), "failed").join(" ")
    expect(lines).not.toContain("in no pool")
    expect(lines).toContain("could not be read")
  })

  test("disable says the same while loading", () => {
    expect(disableConsequences(account(), "loading").join(" ")).toContain("Reading pool membership")
  })
})
