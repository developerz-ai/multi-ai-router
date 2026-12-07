import { describe, expect, test } from "bun:test"
import { describeHero } from "../../src/lib/account-card"
import { heroPhrase, rowWindows } from "../../src/lib/account-row"
import { windowsNote } from "../../src/lib/account-windows-note"
import type { AccountView, QuotaWindowView } from "../../src/lib/api/types"

// The list row's words (#665), derived from the same hero and window data the card prints, so a
// row and a card can never disagree about an account.

const NOW = Date.parse("2026-07-26T08:00:00.000Z")
const MINUTE = 60_000

function account(overrides: Partial<AccountView>): AccountView {
  return {
    id: "acc-1",
    label: "claude-max-1",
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
    priority: 0,
    billing: "subscription",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

function window(overrides: Partial<QuotaWindowView>): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.4,
    utilizationSource: "provider-reported",
    resetsAt: new Date(NOW + 65 * MINUTE).toISOString(),
    resetSource: "provider-reported",
    lastCheckedAt: "2026-07-26T07:59:00.000Z",
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

const availability = (
  status: AccountView["status"],
  quotaWindows: readonly QuotaWindowView[],
  resetsAt: string | null = null,
): NonNullable<AccountView["availability"]> => ({
  configuredStatus: status,
  resetsAt,
  resetSource: resetsAt === null ? "unknown" : "provider-reported",
  lastCheckedAt: null,
  consecutiveFailures: 0,
  inFlight: 0,
  quotaWindows,
})

const phraseFor = (input: Partial<AccountView>, loginLost = false) =>
  heroPhrase(describeHero({ account: account(input), loginLost }, NOW))

describe("heroPhrase", () => {
  test("cooling reads as when it is back; exhausted never counts down", () => {
    const back = new Date(NOW + 47 * MINUTE).toISOString()
    expect(
      phraseFor({ status: "cooling_down", availability: availability("cooling_down", [], back) }),
    ).toBe("back in 47m")
    const exhausted = phraseFor({
      status: "exhausted",
      availability: availability("exhausted", [window({ spent: true })], back),
    })
    expect(exhausted).toBe("Needs top-up")
    expect(exhausted).not.toMatch(/\d/)
  })

  test("a routable countdown is the time its tightest window has left", () => {
    expect(phraseFor({ availability: availability("active", [window({})]) })).toBe("1h 5m left")
    expect(phraseFor({ availability: availability("active", []) })).toBe("Routable")
  })

  test("an estimated return keeps its ~ on the figure; an unknown one says so in words", () => {
    const estimated = phraseFor({
      status: "cooling_down",
      availability: {
        ...availability("cooling_down", [], new Date(NOW + 2 * 60 * MINUTE).toISOString()),
        resetSource: "estimated",
      },
    })
    expect(estimated).toBe("back in ~2h")
    expect(
      phraseFor({ status: "cooling_down", availability: availability("cooling_down", []) }),
    ).toBe("back time unknown")
  })

  test("a lost login and a disabled account say what they are", () => {
    expect(phraseFor({ status: "needs_reauth" }, true)).toBe("Login expired")
    expect(phraseFor({ status: "disabled" })).toBe("Disabled")
  })
})

describe("rowWindows", () => {
  test("the first two windows in display order, and how many more the pane has", () => {
    const { shown, more } = rowWindows([
      window({ window: "seven_day_opus", utilization: 0.1 }),
      window({ window: "seven_day", utilization: 0.66 }),
      window({ window: "five_hour", utilization: 1, spent: true }),
    ])
    expect(shown.map((w) => [w.label, w.utilizationText, w.spent])).toEqual([
      ["5h", "100%", true],
      ["7d", "66%", false],
    ])
    expect(more).toBe(1)
  })
})

describe("windowsNote", () => {
  test("no windows: metered says metered, a subscription says none reported", () => {
    expect(windowsNote(account({ billing: "metered" }), "routable")).toEqual({
      short: "metered",
      long: "metered · no quota windows",
    })
    expect(windowsNote(account({}), "routable")?.short).toBe("no windows")
  })

  test("a dead login's readings are stale: windows unknown", () => {
    const dead = account({ availability: availability("needs_reauth", [window({})]) })
    expect(windowsNote(dead, "reauth")).toEqual({
      short: "windows unknown",
      long: "windows unknown until reconnected",
    })
  })

  test("live windows need no note", () => {
    expect(
      windowsNote(account({ availability: availability("active", [window({})]) }), "routable"),
    ).toBeNull()
  })
})
