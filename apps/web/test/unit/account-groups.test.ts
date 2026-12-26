import { describe, expect, test } from "bun:test"
import {
  groupAccountsByProvider,
  poolNamesFor,
  routablePoolMembers,
} from "../../src/lib/account-groups"
import type { AccountView, PoolView } from "../../src/lib/api/types"

const NOW = Date.parse("2026-09-05T12:00:00.000Z")
const DAY = 86_400_000

function account(overrides: Partial<AccountView>): AccountView {
  return {
    id: overrides.label ?? "acc",
    label: "acc",
    provider: "zai",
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
    billing: "metered",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  }
}

describe("groupAccountsByProvider", () => {
  test("problems first, then the bigger fleet, then name", () => {
    const groups = groupAccountsByProvider(
      [
        account({ label: "z1", provider: "zai" }),
        account({ label: "k1", provider: "kimi" }),
        account({ label: "k2", provider: "kimi" }),
        account({ label: "m1", provider: "minimax", status: "exhausted" }),
      ],
      NOW,
    )
    expect(groups.map((group) => group.provider)).toEqual(["minimax", "kimi", "zai"])
    expect(groups[0]?.attention).toBe(1)
    expect(groups[0]?.worst).toBe("exhausted")
  })

  test("the group with a lost login leads a bigger one that is only out of credit", () => {
    const groups = groupAccountsByProvider(
      [
        account({ label: "k1", provider: "kimi", status: "exhausted" }),
        account({ label: "k2", provider: "kimi" }),
        account({ label: "c1", provider: "openai-oauth", status: "needs_reauth" }),
      ],
      NOW,
    )
    expect(groups.map((group) => group.provider)).toEqual(["openai-oauth", "kimi"])
  })

  test("counts routable now, not merely active — a spent window is not capacity", () => {
    const [group] = groupAccountsByProvider(
      [
        account({ label: "a" }),
        account({
          label: "b",
          availability: {
            configuredStatus: "active",
            resetsAt: null,
            resetSource: "unknown",
            lastCheckedAt: null,
            consecutiveFailures: 0,
            inFlight: 0,
            quotaWindows: [
              {
                window: "five_hour",
                utilization: 1,
                utilizationSource: "gauge",
                resetsAt: null,
                resetSource: "unknown",
                lastCheckedAt: "2026-09-05T11:00:00.000Z",
                spent: true,
                tokensUsed: null,
                tokenLimit: null,
              },
            ],
          },
        }),
      ],
      NOW,
    )
    expect(group?.routable).toBe(1)
    expect(group?.accounts.length).toBe(2)
  })

  test("subscriptions: soonest valid login expiry, and the expired ones form the reconnect queue", () => {
    const cred = (expiresAt: string | null, present = true) => ({
      expiresAt,
      subscriptionType: "max",
      rateLimitTier: null,
      present,
    })
    const [group] = groupAccountsByProvider(
      [
        account({
          label: "s1",
          provider: "anthropic-oauth",
          priority: 3,
          credential: cred(new Date(NOW + 9 * DAY).toISOString()),
        }),
        account({
          label: "s2",
          provider: "anthropic-oauth",
          priority: 1,
          credential: cred(new Date(NOW + 4 * DAY).toISOString()),
        }),
        account({
          label: "s3",
          provider: "anthropic-oauth",
          priority: 2,
          status: "needs_reauth",
          credential: cred(null, false),
        }),
        account({
          label: "s4",
          provider: "anthropic-oauth",
          priority: 4,
          credential: cred(new Date(NOW + 20 * DAY).toISOString(), false),
        }),
        // Switched off: nobody is asked to log it back in, so it is in neither list.
        account({
          label: "s5",
          provider: "anthropic-oauth",
          priority: 5,
          status: "disabled",
          credential: cred(new Date(NOW + DAY).toISOString()),
        }),
      ],
      NOW,
    )
    expect(group?.nextLoginExpiryMs).toBe(NOW + 4 * DAY)
    expect(group?.reconnectable.map((a) => a.label)).toEqual(["s3", "s4"])
    // s2 still works but is inside the 7-day warn window; s1 is not.
    expect(group?.expiring.map((a) => a.label)).toEqual(["s2"])
    // s3 is counted once, s4 (tokens gone, status still active) adds one.
    expect(group?.attention).toBe(2)
    expect(group?.worst).toBe("needs_reauth")
    // Rows in priority order — how a priority-failover pool reads them.
    expect(group?.accounts.map((a) => a.label)).toEqual(["s2", "s3", "s1", "s4", "s5"])
  })

  test("next back: the soonest held account's return, never a routable or exhausted one", () => {
    const held = (label: string, hours: number) =>
      account({
        label,
        status: "cooling_down",
        availability: {
          configuredStatus: "active",
          resetsAt: new Date(NOW + hours * 3_600_000).toISOString(),
          resetSource: "provider-reported",
          lastCheckedAt: null,
          consecutiveFailures: 0,
          inFlight: 0,
        },
      })
    const [group] = groupAccountsByProvider(
      [held("late", 5), held("soon", 1), account({ label: "out", status: "exhausted" })],
      NOW,
    )
    expect(group?.nextBack).toEqual({ atMs: NOW + 3_600_000, estimated: false })
    const [healthy] = groupAccountsByProvider([account({ label: "ok" })], NOW)
    expect(healthy?.nextBack).toBeNull()
  })

  test("cards inside a group follow the chosen order", () => {
    const fleet = [
      account({ label: "b-first", priority: 0 }),
      account({ label: "a-second", priority: 1 }),
    ]
    const labels = (sort: "provider" | "name") =>
      groupAccountsByProvider(fleet, NOW, sort)[0]?.accounts.map((a) => a.label)
    expect(labels("provider")).toEqual(["b-first", "a-second"])
    expect(labels("name")).toEqual(["a-second", "b-first"])
  })

  test("a group of only disabled accounts reads disabled, not active", () => {
    const [group] = groupAccountsByProvider([account({ label: "off", status: "disabled" })], NOW)
    expect(group?.worst).toBe("disabled")
    expect(group?.attention).toBe(0)
  })

  test("an unknown provider id still gets a group, named by its id", () => {
    const [group] = groupAccountsByProvider(
      [account({ label: "x", provider: "brand-new" as AccountView["provider"] })],
      NOW,
    )
    expect(group?.name).toBe("brand-new")
  })
})

describe("poolNamesFor", () => {
  test("names every pool holding any of the accounts, in pool order", () => {
    const pool = (id: string, name: string, ids: readonly string[]): PoolView => ({
      id,
      name,
      policy: "round-robin",
      overflowAccountId: null,
      members: ids.map((accountId) => ({
        accountId,
        label: accountId,
        provider: "zai",
        status: "active",
        weight: 100,
        priority: 0,
      })),
      createdAt: "",
      updatedAt: "",
    })
    const pools = [
      pool("p1", "claude-subs", ["s1", "s2"]),
      pool("p2", "cn", ["z1"]),
      pool("p3", "mixed", ["z1", "s2"]),
    ]
    expect(poolNamesFor(pools, [{ id: "s2" }])).toEqual(["claude-subs", "mixed"])
    expect(poolNamesFor(pools, [{ id: "nobody" }])).toEqual([])
  })
})

function availability(
  overrides: Partial<NonNullable<AccountView["availability"]>>,
): NonNullable<AccountView["availability"]> {
  return {
    configuredStatus: "active",
    resetsAt: null,
    resetSource: "unknown",
    lastCheckedAt: null,
    consecutiveFailures: 0,
    inFlight: 0,
    quotaWindows: [],
    ...overrides,
  }
}

describe("a refused key", () => {
  // A refusal is a cooldown to routing, but no clock fixes a wrong key: it wants the operator.
  test("counts as attention and sorts its group first", () => {
    const groups = groupAccountsByProvider(
      [
        account({ label: "a", provider: "zai" }),
        account({ label: "b", provider: "zai" }),
        account({
          label: "go",
          provider: "opencode-go",
          status: "cooling_down",
          availability: availability({ cooldownReason: "credential-rejected" }),
        }),
      ],
      NOW,
    )
    expect(groups[0]?.provider).toBe("opencode-go")
    expect(groups[0]?.attention).toBe(1)
  })

  test("an ordinary cooldown does not", () => {
    const groups = groupAccountsByProvider(
      [account({ label: "a", status: "cooling_down", availability: availability({}) })],
      NOW,
    )
    expect(groups[0]?.attention).toBe(0)
  })
})

describe("routablePoolMembers", () => {
  const spent = availability({ quotaWindows: [{ spent: true }] as never })
  const pool = {
    members: [
      { accountId: "a", status: "active" },
      { accountId: "b", status: "active" },
      { accountId: "c", status: "cooling_down" },
    ],
  } as unknown as PoolView

  test("a green member whose window is spent is not capacity", () => {
    const accounts = [account({ id: "a", availability: spent }), account({ id: "b" })]
    expect(routablePoolMembers(pool, accounts)).toBe(1)
  })

  test("reads the member's own status while the accounts list has not arrived", () => {
    expect(routablePoolMembers(pool, [])).toBe(2)
  })
})
