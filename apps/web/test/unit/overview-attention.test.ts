import { describe, expect, test } from "bun:test"
import type { ApiKeyView, PoolView } from "../../src/lib/api/types"
import { attentionCount } from "../../src/lib/nav-counts"
import { attentionHref, attentionRows, urgentCount } from "../../src/lib/overview-attention"
import { DAY, fleetAccount, NOW, window, withWindows } from "../support/overview-fleet"

const credential = (renewsAtMs: number) => ({
  expiresAt: new Date(renewsAtMs).toISOString(),
  subscriptionType: "max",
  rateLimitTier: null,
  present: true,
})

function pool(id: string, name: string, accountIds: readonly string[]): PoolView {
  return {
    id,
    name,
    policy: "round-robin",
    overflowAccountId: null,
    members: accountIds.map((accountId) => ({
      accountId,
      label: accountId,
      provider: "anthropic-oauth",
      status: "active",
      weight: 1,
      priority: 1,
    })),
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  }
}

const rowsFor = (accounts: readonly ReturnType<typeof fleetAccount>[], nowMs: number) =>
  attentionRows({ accounts, pools: [], keys: [], nowMs })

function key(overrides: Partial<ApiKeyView> = {}): ApiKeyView {
  return {
    id: `key-${Math.random()}`,
    name: "operator key",
    prefix: "sk-test",
    owner: null,
    ownerKind: null,
    tool: null,
    purpose: null,
    scope: { kind: "all", poolIds: [], accountIds: [] },
    rateLimit: null,
    expiresAt: null,
    revoked: false,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  }
}

describe("attentionRows", () => {
  test("a needs_reauth account is one row with Reconnect", () => {
    const rows = rowsFor([fleetAccount({ id: "a", status: "needs_reauth" })], NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe("reauth")
    expect(rows[0]?.urgent).toBe(true)
    expect(rows[0]?.text).toBe("login expired")
    expect(rows[0]?.action).toEqual({ label: "Reconnect", href: "/accounts?reconnect=a" })
  })

  test("an exhausted account is one row with Re-check, says needs top-up, and carries no time", () => {
    const rows = rowsFor([fleetAccount({ id: "x", status: "exhausted" })], NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.urgent).toBe(true)
    expect(rows[0]?.action).toEqual({ label: "Re-check", href: "/accounts?recheck=x" })
    expect(rows[0]?.text).toContain("needs top-up")
    expect(rows[0]?.text).not.toMatch(/\d/)
  })

  test("reauth rows come before exhausted ones, the quiet rows after both", () => {
    const rows = rowsFor(
      [
        fleetAccount({ label: "soon", credential: credential(NOW + 3 * DAY) }),
        fleetAccount({ label: "broke", status: "exhausted" }),
        fleetAccount({
          label: "refused",
          provider: "zai",
          status: "cooling_down",
          availability: {
            configuredStatus: "active",
            resetsAt: null,
            resetSource: "unknown",
            cooldownReason: "credential-rejected",
            lastCheckedAt: null,
            consecutiveFailures: 1,
            inFlight: 0,
          },
        }),
        fleetAccount({ label: "gone", status: "needs_reauth" }),
      ],
      NOW,
    )
    expect(rows.map((row) => [row.account.label, row.kind, row.urgent])).toEqual([
      ["gone", "reauth", true],
      ["broke", "exhausted", true],
      ["refused", "rejected", false],
      ["soon", "expiring", false],
    ])
  })

  test("nothing renders when nothing needs a person", () => {
    const rows = rowsFor(
      [
        fleetAccount(),
        fleetAccount({ status: "cooling_down" }),
        fleetAccount({ status: "disabled", credential: credential(NOW - DAY) }),
        fleetAccount({ credential: credential(NOW + 20 * DAY) }),
      ],
      NOW,
    )
    expect(rows).toEqual([])
  })

  test("the red count equals the sidebar's urgent count for the same list", () => {
    const fleet = [
      fleetAccount({ status: "needs_reauth" }),
      fleetAccount({ status: "exhausted" }),
      fleetAccount({ status: "exhausted" }),
      fleetAccount({ credential: credential(NOW + DAY) }),
      fleetAccount({ status: "cooling_down" }),
      fleetAccount({ status: "disabled" }),
    ]
    expect(urgentCount(rowsFor(fleet, NOW))).toBe(3)
    expect(urgentCount(rowsFor(fleet, NOW))).toBe(attentionCount(fleet) ?? -1)
  })

  test("the deep link escapes the account id", () => {
    expect(attentionHref("reauth", "a b&c")).toBe("/accounts?reconnect=a%20b%26c")
  })
})

describe("attention inbox details", () => {
  test("one row per reconnect and exhausted account, with stable identities", () => {
    const fleet = [
      fleetAccount({ id: "r1", status: "needs_reauth" }),
      fleetAccount({ id: "r2", status: "needs_reauth" }),
      fleetAccount({ id: "x1", status: "exhausted" }),
      fleetAccount({ id: "healthy" }),
    ]
    const rows = attentionRows({ accounts: fleet, pools: [], keys: [], nowMs: NOW })
    expect(rows.map((row) => row.account.id)).toEqual(["r1", "r2", "x1"])
    expect(rows.every((row) => row.urgent)).toBe(true)
  })

  test("a window at 85% utilization is near-limit; 84.9% is not", () => {
    const args = (utilization: number) => ({
      accounts: [withWindows({}, [window("five_hour", utilization, NOW + 5 * 3_600_000)])],
      pools: [],
      keys: [],
      nowMs: NOW,
    })
    expect(attentionRows(args(0.85)).map((row) => row.kind)).toEqual(["nearLimit"])
    expect(attentionRows(args(0.849)).map((row) => row.kind)).toEqual([])
  })

  test("a key expiring inside 30 days is included; one outside is not", () => {
    const fleet = [fleetAccount({ id: "a" })]
    const rows = attentionRows({
      accounts: fleet,
      pools: [],
      keys: [
        key({ id: "soon", expiresAt: new Date(NOW + 29 * DAY).toISOString() }),
        key({ id: "later", expiresAt: new Date(NOW + 31 * DAY).toISOString() }),
      ],
      nowMs: NOW,
    })
    expect(rows.map((row) => row.kind)).toEqual(["keyExpiry"])
    expect(rows[0]?.text).toContain("29 days")
  })

  test("a login expiring inside seven days is included, and a warning from the API too", () => {
    const rows = attentionRows({
      accounts: [
        fleetAccount({ credential: credential(NOW + 6 * DAY) }),
        fleetAccount({
          credential: { ...credential(NOW + 20 * DAY), renewalRequiredSoon: true },
        }),
      ],
      pools: [],
      keys: [],
      nowMs: NOW,
    })
    expect(rows.map((row) => row.kind)).toEqual(["expiring", "expiring"])
  })

  test("an empty fleet with no keys is an empty inbox", () => {
    expect(attentionRows({ accounts: [], pools: [], keys: [], nowMs: NOW })).toEqual([])
  })

  test("pool names, routable counts and affected key reach are derived from loaded data", () => {
    const target = fleetAccount({ id: "target", status: "needs_reauth" })
    const spare = fleetAccount({ id: "spare", status: "active" })
    const disabled = fleetAccount({ id: "disabled", status: "disabled" })
    const rows = attentionRows({
      accounts: [target, spare, disabled],
      pools: [
        pool("p1", "Primary pool", ["target", "spare"]),
        pool("p2", "Spare pool", ["spare", "disabled"]),
        pool("p3", "Unrelated", ["other"]),
      ],
      keys: [
        key({
          id: "all",
          expiresAt: new Date(NOW + 20 * DAY).toISOString(),
          scope: { kind: "all", poolIds: [], accountIds: [] },
        }),
        key({
          id: "pool",
          expiresAt: new Date(NOW + 20 * DAY).toISOString(),
          scope: { kind: "pools", poolIds: ["p1"], accountIds: [] },
        }),
        key({
          id: "account",
          expiresAt: new Date(NOW + 20 * DAY).toISOString(),
          scope: { kind: "accounts", poolIds: [], accountIds: ["target"] },
        }),
        key({
          id: "elsewhere",
          expiresAt: new Date(NOW + 20 * DAY).toISOString(),
          scope: { kind: "accounts", poolIds: [], accountIds: ["spare"] },
        }),
        key({ id: "revoked", revoked: true }),
        key({ id: "expired", expiresAt: new Date(NOW - DAY).toISOString() }),
      ],
      nowMs: NOW,
    })
    expect(rows).toHaveLength(2)
    const targetRow = rows.find((row) => row.account.id === "target")
    expect(targetRow?.kind).toBe("reauth")
    expect(targetRow?.pools).toEqual(["Primary pool"])
    expect(targetRow?.routable).toEqual({ inPools: 1, total: 1 })
    // Three live keys reach it; the spare-only key, expired key and revoked key do not.
    expect(targetRow?.keyReach).toBe(3)
  })

  test("a row clears as soon as its condition clears, without touching the others", () => {
    const expiring = credential(NOW + 3 * DAY)
    const fleet = [
      fleetAccount({ id: "r", status: "needs_reauth" }),
      fleetAccount({ id: "e", status: "exhausted" }),
      fleetAccount({ id: "t", credential: expiring }),
      withWindows({ id: "w" }, [window("five_hour", 0.9, null)]),
    ]
    const ids = (accounts: readonly ReturnType<typeof fleetAccount>[]) =>
      attentionRows({ accounts, pools: [], keys: [], nowMs: NOW }).map((row) => row.account.id)
    expect(ids(fleet)).toEqual(["r", "e", "t", "w"])
    const reconnected = fleet.map((account) =>
      account.id === "r" ? fleetAccount({ id: "r", credential: expiring }) : account,
    )
    // Reconnecting clears the urgent row; its still-expiring login falls through to a quiet row.
    expect(ids(reconnected)).toEqual(["e", "r", "t", "w"])
    const toppedUp = reconnected.map((account) =>
      account.id === "e" ? fleetAccount({ id: "e", credential: expiring }) : account,
    )
    expect(ids(toppedUp)).toEqual(["r", "e", "t", "w"])
    const renewed = toppedUp.map((account) =>
      ["r", "t", "e"].includes(account.id)
        ? fleetAccount({ id: account.id, credential: credential(NOW + 90 * DAY) })
        : account,
    )
    expect(ids(renewed)).toEqual(["w"])
    const uncrowded = renewed.map((account) =>
      account.id === "w" ? withWindows({ id: "w" }, [window("five_hour", 0.2, null)]) : account,
    )
    expect(ids(uncrowded)).toEqual([])
  })

  test("priority falls through when the top condition clears", () => {
    const args = (status: "needs_reauth" | "active") => ({
      accounts: [fleetAccount({ id: "a", status, credential: credential(NOW + 3 * DAY) })],
      pools: [],
      keys: [],
      nowMs: NOW,
    })
    expect(attentionRows(args("needs_reauth")).map((row) => row.kind)).toEqual(["reauth"])
    expect(attentionRows(args("active")).map((row) => row.kind)).toEqual(["expiring"])
  })

  test("the urgent count stays reauth plus exhausted when quiet rows are present", () => {
    const fleet = [
      fleetAccount({ id: "r", status: "needs_reauth" }),
      fleetAccount({ id: "x", status: "exhausted" }),
      withWindows({ id: "near" }, [window("five_hour", 0.9, null)]),
      fleetAccount({ id: "expiring", credential: credential(NOW + DAY) }),
    ]
    const rows = attentionRows({ accounts: fleet, pools: [], keys: [], nowMs: NOW })
    expect(urgentCount(rows)).toBe(2)
    expect(urgentCount(rows)).toBe(attentionCount(fleet) ?? -1)
  })

  test("an exhausted row has no countdown in its words", () => {
    const rows = attentionRows({
      accounts: [fleetAccount({ status: "exhausted" })],
      pools: [],
      keys: [],
      nowMs: NOW,
    })
    expect(rows[0]?.text).not.toMatch(/\d|in \d|ago/)
  })
})
