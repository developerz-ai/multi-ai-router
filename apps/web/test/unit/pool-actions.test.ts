import { describe, expect, test } from "bun:test"
import type { AccountStatus } from "@multi-ai-router/core"
import type { AccountView, ApiKeyView, PoolMemberView, PoolView } from "../../src/lib/api/types"
import {
  deletePoolConsequences,
  liveKeysNaming,
  removalConsequences,
  removalPatch,
} from "../../src/lib/pool-actions"

function member(id: string, status: AccountStatus = "active"): PoolMemberView {
  return { accountId: id, label: id, provider: "anthropic-oauth", status, weight: 100, priority: 0 }
}

function pool(
  members: readonly PoolMemberView[],
  overflowAccountId: string | null = null,
): PoolView {
  return {
    id: "pool-1",
    name: "claude-fleet",
    policy: "priority-failover",
    overflowAccountId,
    members,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  }
}

function key(name: string, poolIds: readonly string[], revoked = false): ApiKeyView {
  return {
    id: name,
    name,
    prefix: "mar_live_abcd",
    owner: null,
    ownerKind: null,
    tool: null,
    purpose: null,
    scope: { kind: "pools", poolIds, accountIds: [] },
    rateLimit: null,
    expiresAt: null,
    revoked,
    revokedAt: revoked ? "2026-11-02T00:00:00.000Z" : null,
    lastUsedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  }
}

const NO_ACCOUNTS: readonly AccountView[] = []

describe("liveKeysNaming", () => {
  test("only unrevoked pool-scoped keys naming this pool — the ones the server refuses on", () => {
    const keys = [
      key("ci-bot", ["pool-1"]),
      key("old", ["pool-1"], true),
      key("other", ["pool-2"]),
      { ...key("everything", []), scope: { kind: "all" as const, poolIds: [], accountIds: [] } },
    ]
    expect(liveKeysNaming("pool-1", keys).map((entry) => entry.name)).toEqual(["ci-bot"])
  })
})

describe("deletePoolConsequences", () => {
  test("names every live key that would block the delete", () => {
    const lines = deletePoolConsequences(pool([member("a"), member("b")]), [
      key("ci-bot", ["pool-1"]),
      key("laptop", ["pool-1"]),
    ])
    expect(lines.join("\n")).toContain('"ci-bot", "laptop"')
    expect(lines.join("\n")).toContain("2 key(s)")
    expect(lines[0]).toContain("The 2 membership(s)")
  })

  test("says plainly when no live key names the pool", () => {
    const lines = deletePoolConsequences(pool([member("a")]), [key("old", ["pool-1"], true)])
    expect(lines.join("\n")).toContain("No live key names this pool")
  })

  test("keys not loaded: says what it can, without inventing a list", () => {
    const lines = deletePoolConsequences(pool([member("a")]), undefined)
    expect(lines.join("\n")).toContain("refuses the delete while any key names this pool")
  })
})

describe("removal", () => {
  test("the patch keeps every other membership's weight and priority", () => {
    const tuned = { ...member("b"), weight: 300, priority: 2 }
    expect(removalPatch(pool([member("a"), tuned]), "a")).toEqual({
      members: [{ accountId: "b", weight: 300, priority: 2 }],
    })
  })

  test("removing the overflow member clears the overflow designation too", () => {
    expect(removalPatch(pool([member("a"), member("paid")], "paid"), "paid")).toEqual({
      members: [{ accountId: "a", weight: 100, priority: 0 }],
      overflowAccountId: null,
    })
  })

  test("the confirm names the pool's resulting routable count", () => {
    const fleet = pool([member("a"), member("b"), member("c", "cooling_down")])
    const lines = removalConsequences(fleet, "a", NO_ACCOUNTS)
    expect(lines[0]).toBe('"claude-fleet" goes from 2 of 3 routable to 1 of 2 routable.')
  })

  test("removing a member that is not routable leaves the routable figure unchanged", () => {
    const fleet = pool([member("a"), member("c", "exhausted")])
    expect(removalConsequences(fleet, "c", NO_ACCOUNTS)[0]).toBe(
      '"claude-fleet" goes from 1 of 2 routable to 1 of 1 routable.',
    )
  })

  test("leaving nothing routable is called an outage", () => {
    const lines = removalConsequences(
      pool([member("a"), member("b", "exhausted")]),
      "a",
      NO_ACCOUNTS,
    )
    expect(lines.join("\n")).toContain("nothing in this pool can serve")
  })
})
