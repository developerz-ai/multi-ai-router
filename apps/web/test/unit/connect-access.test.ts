import { describe, expect, test } from "bun:test"
import type { AccountView, PoolView } from "../../src/lib/api/types"
import {
  accessBlocker,
  accessSummary,
  connectAccountGroups,
  tickedOf,
  toggleAll,
  toggleOne,
} from "../../src/lib/connect-access"
import { KEY_SCOPE_MAX_TARGETS, scopeInput } from "../../src/lib/key-scope"

// What a person can grant on /connect, and in what words. The rule the whole file holds: nothing is
// granted that was not ticked, and what is ticked is what is sent.

function account(
  id: string,
  provider: AccountView["provider"],
  over: Partial<AccountView> = {},
): AccountView {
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
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  }
}

function pool(id: string, members: readonly AccountView[]): PoolView {
  return {
    id,
    name: id,
    policy: "sticky",
    overflowAccountId: null,
    members: members.map((member) => ({
      accountId: member.id,
      label: member.label,
      provider: member.provider,
      status: member.status,
      weight: 100,
      priority: 0,
    })),
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  }
}

const ids = (count: number) => Array.from({ length: count }, (_, index) => `id-${index}`)

describe("connectAccountGroups", () => {
  const fleet = [
    account("zai-1", "zai"),
    account("sub-b", "anthropic-oauth", { priority: 2 }),
    account("sub-a", "anthropic-oauth", { priority: 1 }),
    account("lease", "generic-key"),
  ]

  test("one group per provider, under the name a person knows it by", () => {
    const groups = connectAccountGroups(fleet)
    expect(groups.map((group) => group.name)).toEqual(["Claude subscriptions", "Z.ai"])
    expect(groups[0]?.accounts.map((entry) => entry.id)).toEqual(["sub-a", "sub-b"])
  })

  test("a leased key is not offered: naming its account would let the key do nothing", () => {
    expect(connectAccountGroups(fleet).flatMap((group) => group.accounts)).not.toContain(fleet[3])
  })

  test("the order holds still when an account gets into trouble under the reader's finger", () => {
    const before = connectAccountGroups(fleet).map((group) => group.provider)
    const troubled = fleet.map((entry) =>
      entry.id === "zai-1" ? { ...entry, status: "exhausted" as const } : entry,
    )
    expect(connectAccountGroups(troubled).map((group) => group.provider)).toEqual(before)
  })
})

describe("a provider's checkbox", () => {
  test("says none, some or all of its accounts", () => {
    expect(tickedOf(["a", "b"], [])).toBe("none")
    expect(tickedOf(["a", "b"], ["a", "x"])).toBe("some")
    expect(tickedOf(["a", "b"], ["b", "a"])).toBe("all")
  })

  test("ticks what is missing, and unticks only when all are ticked", () => {
    expect(toggleAll(["x"], ["a", "b"])).toEqual(["x", "a", "b"])
    expect(toggleAll(["a", "x"], ["a", "b"])).toEqual(["a", "x", "b"])
    expect(toggleAll(["a", "x", "b"], ["a", "b"])).toEqual(["x"])
  })

  test("one account toggles alone", () => {
    expect(toggleOne(["a"], "b")).toEqual(["a", "b"])
    expect(toggleOne(["a", "b"], "a")).toEqual(["b"])
  })
})

describe("scopeInput", () => {
  test("each choice becomes the scope the API takes", () => {
    expect(scopeInput("all", [])).toEqual({ kind: "all" })
    expect(scopeInput("pools", ["p"])).toEqual({ kind: "pools", poolIds: ["p"] })
    expect(scopeInput("accounts", ["a"])).toEqual({ kind: "accounts", accountIds: ["a"] })
  })

  test("a choice with nothing ticked is no scope, never a wider one", () => {
    expect(scopeInput("pools", [])).toBeUndefined()
    expect(scopeInput("accounts", [])).toBeUndefined()
  })
})

describe("accessBlocker", () => {
  const sub = account("sub", "anthropic-oauth")

  test("nothing chosen, or a choice with nothing ticked, cannot be approved", () => {
    expect(accessBlocker(null, [])).toContain("Choose what it may use")
    expect(accessBlocker("pools", [])).toContain("at least one pool")
    expect(accessBlocker("accounts", [])).toContain("at least one account")
  })

  test("a complete choice has nothing in its way", () => {
    expect(accessBlocker("all", [])).toBeNull()
    expect(accessBlocker("accounts", ["a"])).toBeNull()
    expect(accessBlocker("pools", ["p"], [pool("p", [sub])])).toBeNull()
  })

  test("the API takes 100 targets, so 101 is refused here, with the number", () => {
    expect(accessBlocker("accounts", ids(KEY_SCOPE_MAX_TARGETS))).toBeNull()
    const refusal = accessBlocker("accounts", ids(KEY_SCOPE_MAX_TARGETS + 1))
    expect(refusal).toContain("101")
    expect(refusal).toContain("100")
  })

  test("only empty pools can never serve, so they are refused", () => {
    expect(accessBlocker("pools", ["p"], [pool("p", [])])).toContain("no account")
    expect(accessBlocker("pools", ["p", "q"], [pool("p", []), pool("q", [sub])])).toBeNull()
  })
})

describe("accessSummary", () => {
  test("counts what is granted, in words", () => {
    expect(accessSummary({ kind: "all" })).toBe("every account on this router")
    expect(accessSummary({ kind: "pools", poolIds: ["p"] })).toBe("1 pool")
    expect(accessSummary({ kind: "pools", poolIds: ["p", "q"] })).toBe("2 pools")
    expect(accessSummary({ kind: "accounts", accountIds: ["a"] })).toBe("1 account")
    expect(accessSummary({ kind: "accounts", accountIds: ["a", "b"] })).toBe("2 accounts")
  })
})
