import { describe, expect, test } from "bun:test"
import { meteredSummary, mobileAccounts } from "../../src/lib/accounts-mobile"
import { fleetAccount, HOUR, NOW, window, withWindows } from "../support/overview-fleet"

const fleet = [
  withWindows({ label: "later" }, [window("five_hour", 0.3, NOW + 4 * HOUR)]),
  fleetAccount({ label: "out", status: "exhausted" }),
  withWindows({ label: "soon" }, [window("five_hour", 0.6, NOW + HOUR)]),
  fleetAccount({ label: "api-key", provider: "openai-api", billing: "metered" }),
]

describe("mobileAccounts", () => {
  test("soonest back: the person-needed account first, then the soonest reset", () => {
    const { lanes } = mobileAccounts(fleet, "soonest", NOW)
    expect(lanes.name).toBe("Soonest back")
    expect(lanes.lanes.map((lane) => lane.account.label)).toEqual(["out", "soon", "later"])
  })

  test("metered accounts with no windows are held back, not listed among the lanes", () => {
    const { lanes, metered } = mobileAccounts(fleet, "soonest", NOW)
    expect(lanes.lanes.map((lane) => lane.account.label)).not.toContain("api-key")
    expect(metered.lanes.map((lane) => lane.account.label)).toEqual(["api-key"])
  })

  test("follows the page's sort", () => {
    const { lanes } = mobileAccounts(fleet, "name", NOW)
    expect(lanes.name).toBe("By name")
    expect(lanes.lanes.map((lane) => lane.account.label)).toEqual(["later", "out", "soon"])
  })
})

test("the collapsed row counts its accounts", () => {
  expect(meteredSummary(1)).toBe("1 metered account, no windows")
  expect(meteredSummary(3)).toBe("3 metered accounts, no windows")
})
