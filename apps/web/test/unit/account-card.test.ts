import { describe, expect, test } from "bun:test"
import { describeHero, labelSegments } from "../../src/lib/account-card"
import { matchesFilter, providerChips, statusChips } from "../../src/lib/account-filters"
import type { AccountView, QuotaWindowView } from "../../src/lib/api/types"

const NOW = Date.parse("2026-07-26T08:00:00.000Z")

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
    resetsAt: "2026-07-26T10:09:00.000Z",
    resetSource: "provider-reported",
    lastCheckedAt: "2026-07-26T07:59:00.000Z",
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

function availability(
  status: AccountView["status"],
  quotaWindows: readonly QuotaWindowView[],
  resetsAt: string | null = null,
): NonNullable<AccountView["availability"]> {
  return {
    configuredStatus: status,
    resetsAt,
    resetSource: resetsAt === null ? "unknown" : "provider-reported",
    lastCheckedAt: null,
    consecutiveFailures: 0,
    inFlight: 0,
    quotaWindows,
  }
}

describe("describeHero", () => {
  test("an exhausted account never counts down, even over a stored window reset", () => {
    const hero = describeHero(
      {
        account: account({
          status: "exhausted",
          availability: availability("exhausted", [window({ spent: true })], "2026-07-26T09:00Z"),
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.kind).toBe("topup")
    expect(hero.headline).toBe("Needs top-up")
    expect(hero.countdown).toBe(false)
    expect(`${hero.headline} ${hero.detail}`).not.toMatch(/\d/)
    expect(hero.detail).toContain("Top up at the provider, then this re-check brings it back.")
  })

  test("a cooling account leads with the countdown to its binding window and says when", () => {
    const hero = describeHero(
      {
        account: account({
          status: "cooling_down",
          availability: availability("cooling_down", [window({ spent: true, utilization: 1 })]),
        }),
        loginLost: false,
      },
      NOW,
    )
    // The breaker's own reset is unknown here, so it is the window that binds — but one unknown
    // hold makes the whole answer unknown. Cooling with a known breaker reset follows.
    expect(hero.headline).toBe("Unknown")
    expect(hero.trust).toBe("unknown")

    const known = describeHero(
      {
        account: account({
          status: "cooling_down",
          availability: {
            ...availability("cooling_down", [window({ spent: true, utilization: 1 })]),
            resetsAt: "2026-07-26T09:00:00.000Z",
            resetSource: "provider-reported",
          },
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(known.kind).toBe("cooling")
    expect(known.countdown).toBe(true)
    expect(known.headline).toBe("2h 9m")
    expect(known.detail).toContain("back at")
    expect(known.detail).toContain("5h window spent, comes back on its own")
    // Reported is the quiet default: no tag.
    expect(known.trust).toBeNull()
  })

  test("an estimated reset is tagged", () => {
    const hero = describeHero(
      {
        account: account({
          status: "cooling_down",
          availability: {
            ...availability("cooling_down", []),
            resetsAt: "2026-07-26T09:00:00.000Z",
            resetSource: "estimated",
          },
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.headline).toBe("1h")
    expect(hero.trust).toBe("estimated")
    expect(hero.detail).toContain("rate limited")
  })

  test("an active account with a spent window is not routable, and says so", () => {
    const hero = describeHero(
      {
        account: account({ availability: availability("active", [window({ spent: true })]) }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.kind).toBe("cooling")
    expect(hero.detail).toContain("window spent — not routable")
  })

  test("a routable account shows the tightest window's headroom", () => {
    const hero = describeHero(
      {
        account: account({
          availability: availability("active", [
            window({ utilization: 0.2 }),
            window({ window: "seven_day", utilization: 0.62 }),
          ]),
        }),
        loginLost: false,
      },
      NOW,
    )
    // The next event, big: when the tightest window resets, with the headroom under it.
    expect(hero.headline).toBe("2h 9m")
    expect(hero.countdown).toBe(true)
    expect(hero.detail).toContain("until 7d resets at")
    expect(hero.detail).toContain("38% left")
    expect(hero.tight).toBe(false)
  })

  test("a reading whose reset has passed no longer decides the hero", () => {
    const hero = describeHero(
      {
        account: account({
          availability: availability("active", [
            window({ utilization: 0.9, resetsAt: "2026-07-26T07:00:00.000Z" }),
            window({ window: "seven_day", utilization: 0.4, resetsAt: "2026-07-26T10:09:00.000Z" }),
          ]),
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.tight).toBe(false)
    expect(hero.headline).toBe("2h 9m")
    expect(hero.detail).toContain("60% left")
  })

  test("a capped key leads with what is left of the cap in dollars (#597)", () => {
    const capped = (utilization: number, resetsAt: string | null) =>
      describeHero(
        {
          account: account({
            provider: "openrouter",
            availability: availability("active", [
              window({
                window: "spend_limit",
                utilization,
                limitUsd: 30,
                resetsAt,
                resetSource: resetsAt === null ? "unknown" : "provider-reported",
              }),
            ]),
          }),
          loginLost: false,
        },
        NOW,
      )
    const daily = capped(0.587, "2026-07-27T00:00:00.000Z")
    expect(daily.kind).toBe("routable")
    expect(daily.headline).toBe("$12.39")
    expect(daily.detail).toContain("left of the $30.00 key limit")
    expect(daily.detail).toContain("resets")
    expect(daily.countdown).toBe(false)
    expect(daily.tight).toBe(false)
    const never = capped(0.9, null)
    expect(never.headline).toBe("$3.00")
    expect(never.detail).toContain("never resets")
    expect(never.tight).toBe(true)
  })

  test("a cap the provider did not state keeps the percentage headline", () => {
    const hero = describeHero(
      {
        account: account({
          availability: availability("active", [
            window({
              window: "spend_limit",
              utilization: 0.25,
              limitUsd: null,
              resetsAt: null,
              resetSource: "unknown",
            }),
          ]),
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.headline).toBe("75% left")
  })

  test("a routable account at 85% or more of a window reads amber", () => {
    const hero = describeHero(
      {
        account: account({ availability: availability("active", [window({ utilization: 0.9 })]) }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.kind).toBe("routable")
    expect(hero.tight).toBe(true)
  })

  test("a routable account with no stated reset keeps the headroom as its headline", () => {
    const hero = describeHero(
      {
        account: account({
          availability: availability("active", [
            window({ utilization: 0.62, resetsAt: null, resetSource: "unknown" }),
          ]),
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.headline).toBe("38% left")
    expect(hero.countdown).toBe(false)
  })

  test("a lost login and a refused key are both reauth, with the right next step", () => {
    expect(
      describeHero({ account: account({ status: "needs_reauth" }), loginLost: true }, NOW),
    ).toMatchObject({ kind: "reauth", headline: "Login expired" })
    expect(
      describeHero({ account: account({ status: "needs_reauth" }), loginLost: false }, NOW).detail,
    ).toBe("rotate the key in Edit")
    expect(
      describeHero(
        {
          account: account({
            status: "cooling_down",
            availability: {
              ...availability("cooling_down", []),
              cooldownReason: "credential-rejected",
            },
          }),
          loginLost: false,
        },
        NOW,
      ).detail,
    ).toBe("key rejected — rotate it in Edit")
  })
})

describe("describeHero at the edges", () => {
  test("a tie at the latest instant keeps the estimated tag if either hold is estimated", () => {
    const hero = describeHero(
      {
        account: account({
          status: "cooling_down",
          availability: {
            ...availability("cooling_down", [
              window({ spent: true, utilization: 1, resetsAt: "2026-07-26T09:00:00.000Z" }),
            ]),
            resetsAt: "2026-07-26T09:00:00.000Z",
            resetSource: "estimated",
          },
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.trust).toBe("estimated")
  })

  test("a passed reset keeps its local time and claims no probe is running", () => {
    const hero = describeHero(
      {
        account: account({
          status: "cooling_down",
          availability: {
            ...availability("cooling_down", []),
            resetsAt: "2026-07-26T07:30:00.000Z",
            resetSource: "provider-reported",
          },
        }),
        loginLost: false,
      },
      NOW,
    )
    expect(hero.headline).toBe("Reset due")
    expect(hero.countdown).toBe(false)
    expect(hero.detail).toContain("was due at")
    expect(hero.detail).not.toMatch(/re-?checking/i)
  })
})

describe("labelSegments", () => {
  test("breaks only after separators, so a name wraps between words and never inside one", () => {
    expect(labelSegments("platform-relay_eu.west")).toEqual(["platform-", "relay_", "eu.", "west"])
    expect(labelSegments("solo")).toEqual(["solo"])
    expect(labelSegments("trailing-")).toEqual(["trailing-"])
    expect(labelSegments("a-b").join("")).toBe("a-b")
  })
})

describe("account filters", () => {
  const fleet = [
    account({ id: "a", status: "active" }),
    account({ id: "b", status: "exhausted" }),
    account({ id: "c", status: "active", provider: "zai" }),
  ]

  test("status chips count within the chosen provider, and every status is listed", () => {
    const chips = statusChips(fleet, { status: "", provider: "anthropic-oauth" })
    expect(chips.find((chip) => chip.value === "")?.count).toBe(2)
    expect(chips.find((chip) => chip.value === "active")?.count).toBe(1)
    expect(chips.find((chip) => chip.value === "disabled")?.count).toBe(0)
    expect(chips.length).toBe(6)
  })

  test("provider chips list only providers the fleet has, counted within the chosen status", () => {
    const chips = providerChips(fleet, { status: "active", provider: "" })
    expect(chips.map((chip) => chip.value).sort()).toEqual(["", "anthropic-oauth", "zai"])
    expect(chips.find((chip) => chip.value === "anthropic-oauth")?.count).toBe(1)
  })

  test("a selected provider keeps its chip even with nothing left to count", () => {
    const chips = providerChips([], { status: "", provider: "zai" })
    expect(chips.find((chip) => chip.value === "zai")?.count).toBe(0)
  })

  test("both filters intersect", () => {
    const kept = fleet.filter((row) => matchesFilter(row, { status: "active", provider: "zai" }))
    expect(kept.map((row) => row.id)).toEqual(["c"])
  })
})
