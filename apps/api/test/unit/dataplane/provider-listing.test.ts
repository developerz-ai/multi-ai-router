import { describe, expect, test } from "bun:test"
import type { AccountStatus, QuotaWindowState } from "@multi-ai-router/core"
import type { VerifiedKey } from "../../../src/services/dataplane"
import { countProviders, providerListing } from "../../../src/services/dataplane"
import { coolingOf, foldWindows } from "../../../src/services/dataplane/provider-listing"
import { toQuotaEvidence } from "../../../src/services/routing"
import { account, catalog, health, NOW } from "./fixtures"

/**
 * `GET /v1/providers` — which upstreams a key can reach and how deep each pool is.
 *
 * `accounts` counts every in-scope credential whatever its status, so it is not liveness: a reader
 * sizing capacity from it counts an `exhausted` account as capacity. The per-status counts are the
 * answer to that, and they must come from the **live** status — the health-overlaid one routing
 * reads — or an account the breaker cooled a minute ago is still counted `active`.
 */

const ZERO = { active: 0, disabled: 0, cooling_down: 0, exhausted: 0, needs_reauth: 0 }
const NO_BILLING = { subscription: 0, metered: 0, free: 0 }
/** What a row of ordinary metered accounts that report no quota window carries beside its counts. */
const metered = (accounts: number) => ({
  billing: { ...NO_BILLING, metered: accounts },
  windows: [],
})

function fullScope(): VerifiedKey {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "test-key",
    prefix: "mar_live_test",
    scope: { kind: "all" },
    rateLimitRequests: null,
    rateLimitWindowSeconds: null,
    expiresAt: null,
  }
}

function scopedTo(accountIds: readonly string[]): VerifiedKey {
  return { ...fullScope(), scope: { kind: "accounts", accountIds: [...accountIds] } }
}

describe("countProviders", () => {
  test("splits each provider's accounts by status, every status present, summing to accounts", () => {
    const plain = { billing: "metered", readings: [] } as const
    const rows = countProviders([
      { provider: "zai", status: "active", ...plain },
      { provider: "zai", status: "cooling_down", ...plain },
      { provider: "zai", status: "exhausted", ...plain },
      { provider: "zai", status: "needs_reauth", ...plain },
      { provider: "zai", status: "disabled", ...plain },
      { provider: "minimax", status: "active", ...plain },
    ])

    expect(rows).toEqual([
      {
        id: "minimax",
        accounts: 1,
        available: 1,
        statuses: { ...ZERO, active: 1 },
        cooling: [],
        ...metered(1),
      },
      {
        id: "zai",
        accounts: 5,
        // `available` keeps its meaning: a cooldown is a clock, so it still counts.
        available: 2,
        statuses: { active: 1, disabled: 1, cooling_down: 1, exhausted: 1, needs_reauth: 1 },
        cooling: [],
        ...metered(5),
      },
    ])
    for (const row of rows) {
      const sum = Object.values(row.statuses).reduce((total, count) => total + count, 0)
      expect(sum).toBe(row.accounts)
    }
  })

  test("no accounts is no rows, never a provider with zeros", () => {
    expect(countProviders([])).toEqual([])
  })
})

describe("the provider listing", () => {
  test("counts in-scope accounts and how many of them could serve right now", () => {
    const list = providerListing(
      {
        catalog: catalog([
          account("live", { provider: "zai" }),
          account("spent", { provider: "zai", snapshot: { status: "exhausted" } }),
          account("other", { provider: "minimax" }),
        ]),
        health: health(),
      },
      fullScope(),
      NOW,
    )

    expect(list).toEqual([
      {
        id: "minimax",
        accounts: 1,
        available: 1,
        statuses: { ...ZERO, active: 1 },
        cooling: [],
        ...metered(1),
      },
      // The state worth seeing: two credentials exist, one can be used.
      {
        id: "zai",
        accounts: 2,
        available: 1,
        statuses: { ...ZERO, active: 1, exhausted: 1 },
        cooling: [],
        ...metered(2),
      },
    ])
  })

  test("status is the live one: a breaker cooldown or a 402 counts, not the stored active", () => {
    const store = health()
    store.recordFailure(
      "cooled",
      {
        kind: "rate-limited",
        resetsAt: new Date(NOW.getTime() + 60_000),
        resetSource: "provider-reported",
        message: "429",
      },
      NOW,
    )
    store.recordFailure("broke", { kind: "credits-exhausted", message: "402" }, NOW)

    const list = providerListing(
      {
        catalog: catalog([
          account("live", { provider: "zai" }),
          account("cooled", { provider: "zai" }),
          account("broke", { provider: "zai" }),
        ]),
        health: store,
      },
      fullScope(),
      NOW,
    )

    expect(list).toEqual([
      {
        id: "zai",
        accounts: 3,
        available: 2,
        statuses: { ...ZERO, active: 1, cooling_down: 1, exhausted: 1 },
        cooling: [
          {
            until: new Date(NOW.getTime() + 60_000),
            reason: "cooling-down",
            resetSource: "provider-reported",
          },
        ],
        ...metered(3),
      },
    ])
  })

  test("a provider with no in-scope account is absent, not present with a zero", () => {
    const list = providerListing(
      {
        catalog: catalog([
          account("mine", { provider: "zai" }),
          account("theirs", { provider: "minimax" }),
        ]),
        health: health(),
      },
      scopedTo(["mine"]),
      NOW,
    )

    // Absent means "never configured for this key"; `available: 0` would mean "configured and
    // unusable", which is a different thing to tell an operator.
    expect(list.map((entry) => entry.id)).toEqual(["zai"])
  })
})

describe("the provider listing names what the router holds and until when", () => {
  // Prod 2026-11-20: a ChatGPT account sat in `cooling_down` for hours on a weekly window, and the
  // platform holding a router key saw only `cooling_down: 1` — no instant, no reason. A key-holder
  // can now say "the router holds this account until T", for its own scope only.
  const WEEK_END = new Date(NOW.getTime() + 6 * 86_400_000)

  test("a breaker cooldown is listed with its instant, reason and provenance", () => {
    const store = health()
    store.recordFailure(
      "cooled",
      {
        kind: "rate-limited",
        resetsAt: WEEK_END,
        resetSource: "provider-reported",
        message: "429",
      },
      NOW,
    )
    const [row] = providerListing(
      {
        catalog: catalog([
          account("live", { provider: "openai-oauth" }),
          account("cooled", { provider: "openai-oauth" }),
        ]),
        health: store,
      },
      fullScope(),
      NOW,
    )
    expect(row?.cooling).toEqual([
      { until: WEEK_END, reason: "cooling-down", resetSource: "provider-reported" },
    ])
  })

  test("a spent quota window is listed with the window's reset", () => {
    const [row] = providerListing(
      {
        catalog: catalog([
          account("spent", {
            provider: "openai-oauth",
            snapshot: {
              quotaWindows: [
                {
                  window: "seven_day",
                  utilization: 1,
                  utilizationSource: "continuous",
                  resetsAt: WEEK_END,
                  resetSource: "provider-reported",
                  lastCheckedAt: NOW,
                },
              ],
            },
          }),
        ]),
        health: health(),
      },
      fullScope(),
      NOW,
    )
    expect(row?.cooling).toEqual([
      {
        until: WEEK_END,
        reason: "quota-window-spent",
        window: "seven_day",
        resetSource: "provider-reported",
      },
    ])
  })

  test("an expired cooldown is a half-open probe, not a hold, so it is not listed", () => {
    const passed = new Date(NOW.getTime() - 1_000)
    const snapshot = {
      ...account("half-open", { provider: "openai-oauth" }).snapshot,
      status: "cooling_down" as const,
      health: { consecutiveFailures: 1, inFlight: 0, recentTokens: 0, cooldownUntil: passed },
    }
    expect(coolingOf(snapshot, NOW)).toBeUndefined()
  })

  test("a cooling account with no stated instant is held with until null", () => {
    const snapshot = {
      ...account("no-instant", { provider: "openai-oauth" }).snapshot,
      status: "cooling_down" as const,
      health: { consecutiveFailures: 1, inFlight: 0, recentTokens: 0 },
    }
    expect(coolingOf(snapshot, NOW)).toEqual({
      until: null,
      reason: "cooling-down",
      resetSource: null,
    })
  })

  test("an account outside the key's scope is never listed", () => {
    const store = health()
    store.recordFailure(
      "theirs",
      {
        kind: "rate-limited",
        resetsAt: WEEK_END,
        resetSource: "provider-reported",
        message: "429",
      },
      NOW,
    )
    const list = providerListing(
      {
        catalog: catalog([
          account("mine", { provider: "openai-oauth" }),
          account("theirs", { provider: "openai-oauth" }),
        ]),
        health: store,
      },
      scopedTo(["mine"]),
      NOW,
    )
    expect(list[0]?.cooling).toEqual([])
  })
})

describe("the provider listing says how each provider's accounts are billed", () => {
  test("in-scope accounts by billing class, every class present, summing to accounts", () => {
    const accounts = [
      account("plan-a", { provider: "zai", billing: "subscription" }),
      account("plan-b", { provider: "zai", billing: "subscription" }),
      account("key", { provider: "zai", billing: "metered" }),
      account("gift", { provider: "zai", billing: "free" }),
      account("theirs", { provider: "zai", billing: "free" }),
    ]
    const [row] = providerListing(
      { catalog: catalog(accounts), health: health() },
      scopedTo(["plan-a", "plan-b", "key", "gift"]),
      NOW,
    )

    expect(row?.billing).toEqual({ subscription: 2, metered: 1, free: 1 })
    expect(row?.accounts).toBe(4)
  })
})

describe("the provider listing says how much of each quota window is used", () => {
  const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000)
  const reading = (over: Partial<QuotaWindowState> = {}): QuotaWindowState => ({
    window: "five_hour",
    utilization: 0.5,
    utilizationSource: "continuous",
    resetsAt: at(1),
    resetSource: "provider-reported",
    lastCheckedAt: NOW,
    ...over,
  })
  const sub = (id: string, quotaWindows: readonly QuotaWindowState[]) =>
    account(id, { provider: "openai-oauth", billing: "subscription", snapshot: { quotaWindows } })
  const windowsOf = (
    accounts: ReturnType<typeof sub>[],
    scope: VerifiedKey = fullScope(),
    store = health(),
  ) => providerListing({ catalog: catalog(accounts), health: store }, scope, NOW)[0]?.windows

  test("the mean over the accounts that report it, and the earliest reset", () => {
    expect(
      windowsOf([
        sub("a", [
          reading({ utilization: 0.25, resetsAt: at(4) }),
          reading({ window: "seven_day", utilization: 0.75, resetsAt: at(90) }),
        ]),
        sub("b", [reading({ utilization: 0.5, resetsAt: at(2) })]),
        sub("silent", []),
      ]),
    ).toEqual([
      // Two of the three accounts report it: the silent one is not counted as unused.
      { window: "five_hour", accounts: 2, used: 0.375, resetsAt: at(2) },
      { window: "seven_day", accounts: 1, used: 0.75, resetsAt: at(90) },
    ])
  })

  test("the windows come in one order, whatever order the accounts report them in", () => {
    const kinds = windowsOf([
      sub("a", [reading({ window: "spend_limit" }), reading({ window: "seven_day" })]),
      sub("b", [reading({ window: "seven_day_opus" }), reading()]),
    ])?.map((row) => row.window)
    expect(kinds).toEqual(["five_hour", "seven_day", "seven_day_opus", "spend_limit"])
  })

  test("an advisory reading counts: it says who may be blocked, not how old it is", () => {
    // Every ChatGPT window is advisory, so leaving them out would leave that provider with none.
    expect(windowsOf([sub("a", [reading({ advisory: true, utilization: 1 })])])).toEqual([
      { window: "five_hour", accounts: 1, used: 1, resetsAt: at(1) },
    ])
  })

  test("a window that already refilled is left out, not reported as still used", () => {
    expect(windowsOf([sub("a", [reading({ utilization: 1, resetsAt: at(-1) })])])).toEqual([])
    // The instant itself is a refill, as `isWindowSpent` reads it.
    expect(windowsOf([sub("a", [reading({ resetsAt: NOW })])])).toEqual([])
  })

  test("a reading routing retired is left out, and does not drag the mean", () => {
    const retired = toQuotaEvidence({
      window: "five_hour",
      utilization: 1,
      utilizationSource: "continuous",
      resetsAt: at(3),
      resetSource: "provider-reported",
      lastCheckedAt: NOW,
      revision: 2,
      retiredAt: NOW,
      evidenceState: "superseded_by_recovery",
      blocksRouting: false,
    })
    expect(windowsOf([sub("a", [retired]), sub("b", [reading()])])).toEqual([
      { window: "five_hour", accounts: 1, used: 0.5, resetsAt: at(1) },
    ])
  })

  test("a window the provider names without a number is left out, never read as 0", () => {
    const { utilization: _none, ...silent } = reading({ utilizationSource: "threshold-triggered" })
    expect(windowsOf([sub("a", [silent])])).toEqual([])
  })

  test("a reading with no stated reset counts, with a null instant when nobody states one", () => {
    const { resetsAt: _none, ...open } = reading({ utilization: 0.25, resetSource: "unknown" })
    expect(windowsOf([sub("a", [open])])).toEqual([
      { window: "five_hour", accounts: 1, used: 0.25, resetsAt: null },
    ])
    expect(windowsOf([sub("a", [open]), sub("b", [reading({ utilization: 0.75 })])])).toEqual([
      { window: "five_hour", accounts: 2, used: 0.5, resetsAt: at(1) },
    ])
  })

  test("the live reading wins over the stored one, as it does for routing", () => {
    const store = health()
    store.applyRateLimit(
      "a",
      {
        limited: false,
        resetSource: "unknown",
        windows: [],
        quotaWindows: [reading({ utilization: 0.9, lastCheckedAt: new Date(NOW.getTime() + 1) })],
      },
      NOW,
    )
    expect(windowsOf([sub("a", [reading({ utilization: 0.1 })])], fullScope(), store)).toEqual([
      { window: "five_hour", accounts: 1, used: 0.9, resetsAt: at(1) },
    ])
  })

  test("an account outside the key's scope moves neither the mean nor the count", () => {
    const accounts = [
      sub("mine", [reading({ utilization: 0.25, resetsAt: at(4) })]),
      sub("theirs", [reading({ utilization: 1, resetsAt: at(1) })]),
    ]
    expect(windowsOf(accounts, scopedTo(["mine"]))).toEqual([
      { window: "five_hour", accounts: 1, used: 0.25, resetsAt: at(4) },
    ])
  })

  test("a disabled or logged-out account is left out; a cooling or an exhausted one is not", () => {
    const having = (id: string, status: AccountStatus, utilization: number) =>
      account(id, {
        provider: "openai-oauth",
        billing: "subscription",
        snapshot: { status, quotaWindows: [reading({ utilization })] },
      })
    expect(
      windowsOf([
        having("ready", "active", 0.4),
        having("off", "disabled", 0),
        having("logged-out", "needs_reauth", 1),
      ]),
    ).toEqual([{ window: "five_hour", accounts: 1, used: 0.4, resetsAt: at(1) }])
    // Spent is what the number is about: leaving these out would show the key room it does not have.
    expect(
      windowsOf([
        having("ready", "active", 0.25),
        having("cooling", "cooling_down", 1),
        having("empty", "exhausted", 1),
      ]),
    ).toEqual([{ window: "five_hour", accounts: 3, used: 0.75, resetsAt: at(1) }])
  })

  test("nothing reported is no windows", () => {
    expect(foldWindows([])).toEqual([])
  })
})

describe("the provider listing says what is left of a spend cap in dollars", () => {
  const spend = (id: string, utilization: number, limitUsd?: number, status?: AccountStatus) =>
    account(id, {
      provider: "openrouter",
      snapshot: {
        ...(status === undefined ? {} : { status }),
        quotaWindows: [
          {
            window: "spend_limit",
            utilization,
            utilizationSource: "continuous",
            resetSource: "unknown",
            lastCheckedAt: NOW,
            advisory: true,
            ...(limitUsd === undefined ? {} : { limitUsd }),
          },
        ],
      },
    })
  const capOf = (accounts: ReturnType<typeof spend>[], scope: VerifiedKey = fullScope()) =>
    providerListing({ catalog: catalog(accounts), health: health() }, scope, NOW)[0]?.windows[0]

  test("no account states its cap: no dollars, never a zero", () => {
    const window = capOf([spend("a", 0.5)])
    expect(window).toMatchObject({ window: "spend_limit", accounts: 1, used: 0.5 })
    expect(window?.cap).toBeUndefined()
  })

  test("a spent or overdrawn cap leaves nothing, and takes nothing from another account's", () => {
    expect(capOf([spend("spent", 1, 30)])?.cap).toEqual({ limitUsd: 30, leftUsd: 0 })
    expect(capOf([spend("over", 1.5, 30), spend("fresh", 0, 10)])?.cap).toEqual({
      limitUsd: 40,
      leftUsd: 10,
    })
    expect(capOf([spend("zero", 1, 0)])?.cap).toEqual({ limitUsd: 0, leftUsd: 0 })
  })

  test("the sums run over the accounts that state a cap; the mean still counts the others", () => {
    expect(capOf([spend("a", 0.25, 40), spend("b", 0.5, 20), spend("silent", 0.75)])).toMatchObject(
      { accounts: 3, used: 0.5, cap: { limitUsd: 60, leftUsd: 40 } },
    )
  })

  test("only the accounts behind `used`: not one outside the scope, disabled or logged out", () => {
    const accounts = [
      spend("mine", 0.5, 20),
      spend("theirs", 0, 1_000),
      spend("off", 0, 500, "disabled"),
      spend("logged-out", 0, 500, "needs_reauth"),
    ]
    expect(capOf(accounts, scopedTo(["mine", "off", "logged-out"]))).toMatchObject({
      accounts: 1,
      cap: { limitUsd: 20, leftUsd: 10 },
    })
  })
})
