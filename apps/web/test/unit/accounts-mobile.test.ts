import { describe, expect, test } from "bun:test"
import { groupAccountsByProvider } from "../../src/lib/account-groups"
import type { AccountSort } from "../../src/lib/account-sort"
import {
  meteredSummary,
  mobileLanes,
  orderMobileAccounts,
  reconnectQueues,
} from "../../src/lib/accounts-mobile"
import type { AccountView } from "../../src/lib/api/types"
import { fleetAccount, HOUR, NOW, window, withWindows } from "../support/overview-fleet"

const fleet = [
  withWindows({ label: "later" }, [window("five_hour", 0.3, NOW + 4 * HOUR)]),
  fleetAccount({ label: "out", status: "exhausted" }),
  withWindows({ label: "soon" }, [window("five_hour", 0.6, NOW + HOUR)]),
  fleetAccount({ label: "api-key", provider: "openai-api", billing: "metered" }),
]

/** What the page does: group as the desktop does, order, then draw lanes. */
function mobileAccounts(accounts: readonly AccountView[], sort: AccountSort) {
  const groups = groupAccountsByProvider(accounts, NOW, sort)
  return mobileLanes(orderMobileAccounts(groups, sort, NOW), sort, NOW)
}

const labels = (accounts: readonly AccountView[], sort: AccountSort) =>
  mobileAccounts(accounts, sort).lanes.lanes.map((lane) => lane.account.label)

describe("mobileAccounts", () => {
  test("soonest back: the person-needed account first, then the soonest reset", () => {
    const { lanes } = mobileAccounts(fleet, "soonest")
    expect(lanes.name).toBe("Soonest back")
    expect(labels(fleet, "soonest")).toEqual(["out", "soon", "later"])
  })

  test("metered accounts with no windows are held back, not listed among the lanes", () => {
    const { lanes, metered } = mobileAccounts(fleet, "soonest")
    expect(lanes.lanes.map((lane) => lane.account.label)).not.toContain("api-key")
    expect(metered.lanes.map((lane) => lane.account.label)).toEqual(["api-key"])
  })

  test("follows the page's sort", () => {
    expect(mobileAccounts(fleet, "name").lanes.name).toBe("By name")
    expect(labels(fleet, "name")).toEqual(["later", "out", "soon"])
  })

  test("by provider keeps each provider's accounts together, in the desktop's group order", () => {
    // Priorities alone would read claude-1, zai-1, claude-2: providers interleaved.
    const mixed = [
      withWindows({ label: "claude-1", priority: 1 }, [window("five_hour", 0.1, NOW + HOUR)]),
      withWindows({ label: "zai-1", priority: 2, provider: "zai" }, [
        window("five_hour", 0.1, NOW + HOUR),
      ]),
      withWindows({ label: "claude-2", priority: 3 }, [window("five_hour", 0.1, NOW + HOUR)]),
    ]
    expect(labels(mixed, "provider")).toEqual(["claude-1", "claude-2", "zai-1"])
    const groupOrder = groupAccountsByProvider(mixed, NOW, "provider").map((g) => g.provider)
    expect(groupOrder).toEqual(["anthropic-oauth", "zai"])
  })
})

test("the phone's one Reconnect pair walks every group's queue", () => {
  const gone = fleetAccount({ label: "gone", status: "needs_reauth" })
  const soon = fleetAccount({
    label: "soon",
    credential: {
      present: true,
      expiresAt: new Date(NOW + 2 * 24 * HOUR).toISOString(),
      renewalRequiredSoon: true,
    } as AccountView["credential"],
  })
  const queues = reconnectQueues(groupAccountsByProvider([gone, soon, ...fleet], NOW))
  expect(queues.reconnectable.map((a) => a.label)).toEqual(["gone"])
  expect(queues.expiring.map((a) => a.label)).toEqual(["soon"])
})

test("the collapsed row counts its accounts", () => {
  expect(meteredSummary(1)).toBe("1 metered account, no windows")
  expect(meteredSummary(3)).toBe("3 metered accounts, no windows")
})
