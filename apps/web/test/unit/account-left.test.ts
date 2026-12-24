import { describe, expect, test } from "bun:test"
import { accountLeft } from "../../src/lib/account-left"
import type { AccountView, QuotaWindowView } from "../../src/lib/api/types"

const NOW = Date.parse("2026-12-24T12:00:00Z")
const HOUR = 3_600_000
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

const quota = (over: Partial<QuotaWindowView>): QuotaWindowView => ({
  window: "five_hour",
  utilization: 0.34,
  utilizationSource: "provider-reported",
  resetsAt: at(2 * HOUR),
  resetSource: "provider-reported",
  lastCheckedAt: at(-60_000),
  spent: false,
  tokensUsed: null,
  tokenLimit: null,
  ...over,
})

function account(over: Partial<AccountView>, windows: readonly QuotaWindowView[] = []) {
  const view: AccountView = {
    id: "a",
    label: "a",
    provider: "openai-oauth",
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
    createdAt: at(-HOUR),
    updatedAt: at(-HOUR),
    availability: {
      configuredStatus: "active",
      resetsAt: null,
      resetSource: "unknown",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      inFlight: 0,
      quotaWindows: windows,
    },
    ...over,
  }
  return view
}

describe("accountLeft", () => {
  test("names the window with the least left, because that one stops the account", () => {
    const windows = [quota({}), quota({ window: "seven_day", utilization: 0.58 })]
    expect(accountLeft(account({}, windows), NOW)).toBe("42% of 7d left")
  })

  test("a window that has refilled since its reading says nothing about now", () => {
    const old = quota({ window: "seven_day", utilization: 0.99, resetsAt: at(-HOUR) })
    expect(accountLeft(account({}, [old, quota({})]), NOW)).toBe("66% of 5h left")
  })

  test("a key with a cap has dollars left", () => {
    const cap = quota({ window: "spend_limit", utilization: 0.25, limitUsd: 50, resetsAt: null })
    expect(accountLeft(account({ provider: "openrouter" }, [cap]), NOW)).toBe(
      "$37.50 of $50.00 left",
    )
  })

  test("a prepaid balance is what is left where there is no window", () => {
    const prepaid = account({
      balance: {
        kind: "read",
        amounts: [{ currency: "USD", available: 4.2 }],
        fetchedAt: at(-60_000),
        stale: false,
      },
    })
    expect(accountLeft(prepaid, NOW)).toBe("$4.20 left")
  })

  test("an account that is held says when it is back, never a share", () => {
    const spent = quota({ utilization: 1, spent: true, resetsAt: at(47 * 60_000) })
    expect(accountLeft(account({}, [spent]), NOW)).toBe("back in 47m")
  })

  test("no clock is promised for one that waits for a person", () => {
    expect(accountLeft(account({ status: "exhausted" }, [quota({})]), NOW)).toBe("Needs top-up")
  })

  test("says nothing where nothing is known", () => {
    expect(accountLeft(account({}), NOW)).toBeNull()
    expect(accountLeft(account({}, [quota({ utilization: null })]), NOW)).toBeNull()
    expect(accountLeft(account({ status: "disabled" }, [quota({})]), NOW)).toBeNull()
  })
})
