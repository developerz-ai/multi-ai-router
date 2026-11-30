import { describe, expect, test } from "bun:test"
import type { RoutingPolicy } from "@multi-ai-router/core"
import type {
  AccountView,
  PoolMemberView,
  PoolView,
  QuotaWindowView,
} from "../../src/lib/api/types"
import { ordinal, poolLayout } from "../../src/lib/pool-order"

const byId = (accounts: readonly AccountView[]) =>
  new Map(accounts.map((entry) => [entry.id, entry] as const))

const NOW = Date.parse("2026-11-30T12:00:00.000Z")

function member(id: string, tuning: { weight?: number; priority?: number } = {}): PoolMemberView {
  return {
    accountId: id,
    label: id,
    provider: "anthropic-oauth",
    status: "active",
    weight: tuning.weight ?? 100,
    priority: tuning.priority ?? 0,
  }
}

function pool(
  policy: RoutingPolicy,
  members: readonly PoolMemberView[],
  overflowAccountId: string | null = null,
): PoolView {
  return {
    id: "pool-1",
    name: "claude-fleet",
    policy,
    overflowAccountId,
    members,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  }
}

function continuous(utilization: number): QuotaWindowView {
  return {
    window: "five_hour",
    utilization,
    utilizationSource: "continuous",
    resetsAt: "2026-11-30T14:00:00.000Z",
    resetSource: "provider-reported",
    lastCheckedAt: "2026-11-30T11:59:00.000Z",
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
  }
}

function account(id: string, windows: readonly QuotaWindowView[] = []): AccountView {
  return {
    id,
    label: id,
    provider: "anthropic-oauth",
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
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    availability: {
      configuredStatus: "active",
      resetsAt: null,
      resetSource: "unknown",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      inFlight: 0,
      quotaWindows: windows,
    },
  }
}

const ids = (layout: ReturnType<typeof poolLayout>) =>
  layout.ordered.map((entry) => entry.member.accountId)

describe("poolLayout — chip order is the order of tries", () => {
  test("priority-failover: lower priority first, declared order breaks ties, marker is p<n>", () => {
    const layout = poolLayout(
      pool("priority-failover", [
        member("c", { priority: 2 }),
        member("a", { priority: 0 }),
        member("b2", { priority: 1 }),
        member("b1", { priority: 1 }),
      ]),
      byId([]),
      NOW,
    )
    expect(ids(layout)).toEqual(["a", "b2", "b1", "c"])
    expect(layout.ordered.map((entry) => entry.marker)).toEqual(["p0", "p1", "p1", "p2"])
  })

  test("weighted: heaviest first, declared order breaks ties, marker carries the weight", () => {
    const layout = poolLayout(
      pool("weighted", [
        member("pro-1", { weight: 100 }),
        member("max-20x", { weight: 300 }),
        member("pro-2", { weight: 100 }),
      ]),
      byId([]),
      NOW,
    )
    expect(ids(layout)).toEqual(["max-20x", "pro-1", "pro-2"])
    expect(layout.ordered.map((entry) => entry.marker)).toEqual([
      "1st · w 300",
      "2nd · w 100",
      "3rd · w 100",
    ])
  })

  test("quota-aware: most continuous headroom first, unread members after in declared order", () => {
    const layout = poolLayout(
      pool("quota-aware", [member("unread"), member("busy"), member("fresh"), member("half")]),
      byId([
        account("unread"),
        account("busy", [continuous(0.9)]),
        account("fresh", [continuous(0.1)]),
        account("half", [continuous(0.5)]),
      ]),
      NOW,
    )
    expect(ids(layout)).toEqual(["fresh", "half", "busy", "unread"])
    expect(layout.ordered.map((entry) => entry.marker)).toEqual(["1st", "2nd", "3rd", "4th"])
  })

  test("quota-aware ignores a non-continuous reading and one whose reset has passed", () => {
    const threshold = { ...continuous(0.1), utilizationSource: "threshold" }
    const stale = { ...continuous(0.05), resetsAt: "2026-11-30T11:00:00.000Z" }
    const layout = poolLayout(
      pool("quota-aware", [member("threshold"), member("stale"), member("read")]),
      byId([
        account("threshold", [threshold]),
        account("stale", [stale]),
        account("read", [continuous(0.7)]),
      ]),
      NOW,
    )
    expect(ids(layout)).toEqual(["read", "threshold", "stale"])
  })

  for (const policy of ["sticky", "round-robin", "least-used"] as const) {
    test(`${policy}: declared order, no marker — the head rotates, so no fixed rank is true`, () => {
      const layout = poolLayout(pool(policy, [member("b"), member("a")]), byId([]), NOW)
      expect(ids(layout)).toEqual(["b", "a"])
      expect(layout.ordered.every((entry) => entry.marker === null)).toBe(true)
    })
  }

  test("weighted: an unavailable member is unranked and tried after every eligible one", () => {
    const exhausted = { ...member("max-20x", { weight: 300 }), status: "exhausted" as const }
    const layout = poolLayout(
      pool("weighted", [exhausted, member("pro-1", { weight: 100 })]),
      byId([]),
      NOW,
    )
    expect(ids(layout)).toEqual(["pro-1", "max-20x"])
    expect(layout.ordered.map((entry) => entry.marker)).toEqual(["1st · w 100", "w 300"])
  })

  test("quota-aware: an unavailable member gets no rank, however much headroom it reads", () => {
    const cooling = { ...member("cool"), status: "cooling_down" as const }
    const layout = poolLayout(
      pool("quota-aware", [cooling, member("busy")]),
      byId([account("cool", [continuous(0.0)]), account("busy", [continuous(0.8)])]),
      NOW,
    )
    expect(ids(layout)).toEqual(["busy", "cool"])
    expect(layout.ordered.map((entry) => entry.marker)).toEqual(["1st", null])
  })

  test("an active member with a spent window is not eligible either", () => {
    const spent = { ...continuous(1), spent: true }
    const layout = poolLayout(
      pool("quota-aware", [member("spent"), member("ok")]),
      byId([account("spent", [spent]), account("ok", [continuous(0.5)])]),
      NOW,
    )
    expect(layout.ordered.map((entry) => entry.marker)).toEqual(["1st", null])
    expect(ids(layout)).toEqual(["ok", "spent"])
  })

  test("priority-failover keeps the configured p<n> on an unavailable member: it is a setting", () => {
    const down = { ...member("a", { priority: 0 }), status: "exhausted" as const }
    const layout = poolLayout(
      pool("priority-failover", [down, member("b", { priority: 1 })]),
      byId([]),
      NOW,
    )
    expect(ids(layout)).toEqual(["a", "b"])
    expect(layout.ordered.map((entry) => entry.marker)).toEqual(["p0", "p1"])
  })

  test("the overflow member is parked, never in the ordered list", () => {
    const layout = poolLayout(
      pool(
        "priority-failover",
        [member("paid", { priority: 0 }), member("sub", { priority: 1 })],
        "paid",
      ),
      byId([]),
      NOW,
    )
    expect(ids(layout)).toEqual(["sub"])
    expect(layout.ordered[0]?.marker).toBe("p1")
    expect(layout.parked?.accountId).toBe("paid")
  })

  test("an overflow id that is not a member parks nothing", () => {
    const layout = poolLayout(pool("sticky", [member("a")], "ghost"), byId([]), NOW)
    expect(layout.parked).toBeNull()
    expect(ids(layout)).toEqual(["a"])
  })
})

describe("ordinal", () => {
  test("english suffixes, teens included", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "101st",
    ])
  })
})
