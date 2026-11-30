import { describe, expect, test } from "bun:test"
import { parseDeepLink, withoutDeepLink } from "../../src/lib/account-deep-link"

describe("parseDeepLink", () => {
  test("reads each action Overview links with, and its account id", () => {
    expect(parseDeepLink("?reconnect=acc-1")).toEqual({ action: "reconnect", accountId: "acc-1" })
    expect(parseDeepLink("?recheck=acc-2")).toEqual({ action: "recheck", accountId: "acc-2" })
    expect(parseDeepLink("?edit=acc-3")).toEqual({ action: "edit", accountId: "acc-3" })
  })

  test("no action, or an empty id, is no link", () => {
    expect(parseDeepLink("")).toBeNull()
    expect(parseDeepLink("?status=active")).toBeNull()
    expect(parseDeepLink("?edit=")).toBeNull()
  })
})

describe("withoutDeepLink", () => {
  test("drops every action param and keeps the rest", () => {
    expect(withoutDeepLink("?edit=a&recheck=b&reconnect=c")).toBe("")
    expect(withoutDeepLink("?recheck=a&tab=x")).toBe("?tab=x")
  })
})
