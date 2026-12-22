import { describe, expect, test } from "bun:test"
import type { AccountView, PoolView } from "../../src/lib/api/types"
import { reachableAccountIds, scopeReachCounts, scopeReaches } from "../../src/lib/key-scope"

function account(id: string, provider: AccountView["provider"]): AccountView {
  return {
    id,
    label: id,
    provider,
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
  }
}

const accounts = [account("sub", "anthropic-oauth"), account("zai", "zai")]
const withStatus = (a: AccountView, status: AccountView["status"]): AccountView => ({
  ...a,
  status,
})
const spent = (a: AccountView): AccountView => ({
  ...a,
  availability: {
    configuredStatus: "active",
    resetsAt: null,
    resetSource: "unknown",
    lastCheckedAt: new Date(0).toISOString(),
    consecutiveFailures: 0,
    inFlight: 0,
    quotaWindows: [
      {
        window: "five_hour",
        spent: true,
        utilization: 1,
        utilizationSource: "provider-reported",
        resetsAt: null,
        resetSource: "unknown",
        lastCheckedAt: new Date(0).toISOString(),
        tokensUsed: null,
        tokenLimit: null,
      },
    ],
  },
})
const pools: PoolView[] = [
  {
    id: "p-claude",
    name: "claude-subs",
    policy: "priority-failover",
    overflowAccountId: null,
    members: [
      {
        accountId: "sub",
        label: "sub",
        provider: "anthropic-oauth",
        status: "active",
        weight: 100,
        priority: 1,
      },
    ],
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "p-cn",
    name: "cn",
    policy: "round-robin",
    overflowAccountId: null,
    members: [
      {
        accountId: "zai",
        label: "zai",
        provider: "zai",
        status: "active",
        weight: 100,
        priority: 0,
      },
    ],
    createdAt: "",
    updatedAt: "",
  },
]
const isSub = (a: AccountView) => a.provider === "anthropic-oauth"

describe("key scope reach", () => {
  test("all reaches everything", () => {
    expect([
      ...reachableAccountIds({ kind: "all", poolIds: [], accountIds: [] }, pools, accounts),
    ]).toEqual(["sub", "zai"])
  })

  test("a pool scope reaches exactly its members — intersection, never wider", () => {
    expect(
      scopeReaches({ kind: "pools", poolIds: ["p-cn"], accountIds: [] }, pools, accounts, isSub),
    ).toBe(false)
    expect(
      scopeReaches(
        { kind: "pools", poolIds: ["p-claude"], accountIds: [] },
        pools,
        accounts,
        isSub,
      ),
    ).toBe(true)
  })

  test("an explicit account scope reaches only the named ids", () => {
    expect(
      scopeReaches({ kind: "accounts", poolIds: [], accountIds: ["zai"] }, pools, accounts, isSub),
    ).toBe(false)
    expect(
      scopeReaches({ kind: "accounts", poolIds: [], accountIds: ["sub"] }, pools, accounts, isSub),
    ).toBe(true)
  })

  test("reach counts deduplicate overlapping members and count only routable-now accounts", () => {
    const [basePool] = pools
    if (!basePool) throw new Error("broken fixture")
    const [baseMember] = basePool.members
    const [first, second] = accounts
    if (!baseMember || !first || !second) throw new Error("broken fixture")
    const overlap: PoolView[] = [
      ...pools,
      {
        ...basePool,
        id: "p-claude-copy",
        members: [...basePool.members, { ...baseMember, accountId: "zai" }],
      },
    ]
    expect(
      scopeReachCounts(
        { kind: "pools", poolIds: ["p-claude", "p-claude-copy"], accountIds: [] },
        overlap,
        [...accounts, account("outside", "zai")],
      ),
    ).toEqual({ total: 2, routable: 2 })

    const mixed = [spent(first), withStatus(second, "cooling_down")]
    expect(scopeReachCounts({ kind: "all", poolIds: [], accountIds: [] }, [], mixed)).toEqual({
      total: 2,
      routable: 0,
    })
    expect(
      scopeReachCounts(
        { kind: "accounts", poolIds: [], accountIds: ["sub", "sub", "unknown", "zai"] },
        [],
        [first, withStatus(second, "cooling_down"), account("outside", "zai")],
      ),
    ).toEqual({ total: 3, routable: 1 })
  })
  // As the API sends one: its login lives in the CLI's directory, so `hasCredential` is false.
  const subscription = (present: boolean): AccountView => ({
    ...account("sub", "anthropic-oauth"),
    hasCredential: false,
    credential: { present, expiresAt: null, subscriptionType: "max", rateLimitTier: null },
  })

  test("a logged-in subscription and a keyless local endpoint are routable", () => {
    expect(
      scopeReachCounts(
        { kind: "all", poolIds: [], accountIds: [] },
        [],
        [subscription(true), { ...account("local", "ollama"), hasCredential: false }],
      ),
    ).toEqual({ total: 2, routable: 2 })
  })

  test("a subscription nobody has logged in remains reachable but cannot route", () => {
    expect(
      scopeReachCounts({ kind: "all", poolIds: [], accountIds: [] }, [], [subscription(false)]),
    ).toEqual({ total: 1, routable: 0 })
  })
})
