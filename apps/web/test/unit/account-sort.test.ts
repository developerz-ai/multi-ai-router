import { describe, expect, test } from "bun:test"
import { nextBack, nextBackMs, sortAccounts } from "../../src/lib/account-sort"
import type { AccountView, QuotaWindowView } from "../../src/lib/api/types"

const HOUR = 3_600_000
const NOW = Date.parse("2026-07-26T08:00:00.000Z")
const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString()

function window(overrides: Partial<QuotaWindowView>): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.4,
    utilizationSource: "provider-reported",
    resetsAt: at(3),
    resetSource: "provider-reported",
    lastCheckedAt: at(0),
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

function account(
  id: string,
  overrides: Partial<AccountView> = {},
  windows: readonly QuotaWindowView[] = [],
  resetsAt: string | null = null,
): AccountView {
  const status = overrides.status ?? "active"
  return {
    id,
    label: id,
    provider: "anthropic-oauth",
    status,
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 1,
    priority: 0,
    billing: "subscription",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    availability: {
      configuredStatus: status,
      resetsAt,
      resetSource: resetsAt === null ? "unknown" : "provider-reported",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      inFlight: 0,
      quotaWindows: windows,
    },
    ...overrides,
  }
}

const ids = (accounts: readonly AccountView[]) => accounts.map((a) => a.id)

describe("sortAccounts · Soonest back", () => {
  test("person-needed first, then soonest reset, then unknown, then no windows, disabled last", () => {
    const fleet = [
      account("metered", { provider: "openai-api", billing: "metered" }),
      account("off", { status: "disabled" }, [window({ resetsAt: at(0.5) })]),
      account("in-5h", {}, [window({ resetsAt: at(5) })]),
      account("cooling-1h", { status: "cooling_down" }, [], at(1)),
      account("unknown", {}, [window({ resetsAt: null, resetSource: "unknown" })]),
      account("topup", { status: "exhausted" }, [window({ resetsAt: at(0.1) })]),
      account("reauth", { status: "needs_reauth" }),
      account("in-2h", {}, [window({ resetsAt: at(2) })]),
    ]
    expect(ids(sortAccounts(fleet, "soonest", NOW))).toEqual([
      "reauth",
      "topup",
      "cooling-1h",
      "in-2h",
      "in-5h",
      "unknown",
      "metered",
      "off",
    ])
  })

  test("a lost login leads, ahead of an account out of credit whose name sorts first", () => {
    const fleet = [
      account("a-topup", { status: "exhausted" }),
      account("z-reauth", { status: "needs_reauth" }),
    ]
    expect(ids(sortAccounts(fleet, "soonest", NOW))).toEqual(["z-reauth", "a-topup"])
  })

  test("a spent window holds the account until the latest hold clears", () => {
    const spent = account("spent", {}, [
      window({ spent: true, resetsAt: at(1) }),
      window({ window: "seven_day", spent: true, resetsAt: at(20) }),
    ])
    expect(nextBackMs(spent, NOW)).toBe(NOW + 20 * HOUR)
  })

  test("an elapsed reset is not a next event: the later live one wins Soonest back", () => {
    const stale = account("stale", {}, [
      window({ resetsAt: at(-1) }),
      window({ window: "seven_day", resetsAt: at(2) }),
    ])
    const soon = account("soon", {}, [window({ resetsAt: at(1) })])
    expect(nextBackMs(stale, NOW)).toBe(NOW + 2 * HOUR)
    expect(ids(sortAccounts([stale, soon], "soonest", NOW))).toEqual(["soon", "stale"])
  })

  test("an elapsed hold is not an upcoming return and does not outrank a future one", () => {
    const overdue = account("overdue", { status: "cooling_down" }, [], at(-1))
    const future = account("future", { status: "cooling_down" }, [], at(1))
    expect(nextBack(overdue, NOW)).toBeNull()
    expect(ids(sortAccounts([overdue, future], "soonest", NOW))).toEqual(["future", "overdue"])
  })

  test("carries whether the next-back instant is the router's estimate", () => {
    const guessed = account("g", {}, [window({ resetsAt: at(1), resetSource: "estimated" })])
    expect(nextBack(guessed, NOW)).toEqual({ atMs: NOW + HOUR, estimated: true })
    const stated = account("s", {}, [window({ resetsAt: at(1) })])
    expect(nextBack(stated, NOW)).toEqual({ atMs: NOW + HOUR, estimated: false })
  })

  test("an exhausted account has no next-back instant, whatever a window still says", () => {
    const topup = account("topup", { status: "exhausted" }, [window({ resetsAt: at(1) })])
    expect(nextBackMs(topup, NOW)).toBeNull()
  })

  test("a lost subscription login needs a person even while the status still reads active", () => {
    const lost = account("lost", {
      credential: {
        expiresAt: at(-1),
        subscriptionType: "max",
        rateLimitTier: null,
        present: false,
      },
    })
    const fresh = account("fresh", {}, [window({ resetsAt: at(1) })])
    expect(ids(sortAccounts([fresh, lost], "soonest", NOW))).toEqual(["lost", "fresh"])
  })
})

describe("sortAccounts · Provider and Name", () => {
  const fleet = [
    account("b", { label: "zeta", priority: 0 }),
    account("a", { label: "alpha", priority: 1 }),
    account("c", { label: "Mid", priority: 0 }),
  ]

  test("Provider reads the routing order: priority, then label", () => {
    expect(ids(sortAccounts(fleet, "provider", NOW))).toEqual(["c", "b", "a"])
  })

  test("Name is the label alone, case-insensitive", () => {
    expect(ids(sortAccounts(fleet, "name", NOW))).toEqual(["a", "c", "b"])
  })

  test("never mutates its input", () => {
    const before = ids(fleet)
    sortAccounts(fleet, "name", NOW)
    expect(ids(fleet)).toEqual(before)
  })
})
