import { describe, expect, test } from "bun:test"
import {
  detailIdFromSearch,
  withDetail,
  withoutDetail,
} from "../../src/routes/accounts/account-detail-url"

describe("account detail URL", () => {
  test("opens a pane directly from a link", () => {
    expect(detailIdFromSearch("?account=acc-1")).toBe("acc-1")
    expect(detailIdFromSearch("?tab=x&account=acc%201")).toBe("acc 1")
    expect(detailIdFromSearch("?account=")).toBeNull()
    expect(detailIdFromSearch("?recheck=acc-1")).toBeNull()
  })

  test("opening keeps the other query params, including one-shot actions", () => {
    expect(withDetail("?reconnect=acc-1&tab=x", "acc-1")).toBe(
      "?reconnect=acc-1&tab=x&account=acc-1",
    )
    expect(withDetail("", "acc 1")).toBe("?account=acc+1")
  })

  test("closing only removes the detail param", () => {
    expect(withoutDetail("?account=acc-1&tab=x")).toBe("?tab=x")
    expect(withoutDetail("?account=acc-1")).toBe("")
    expect(withoutDetail("?tab=x")).toBe("?tab=x")
  })

  test("open and close are inverses", () => {
    const search = "?status=cooling_down&tab=x"
    expect(withoutDetail(withDetail(search, "acc-1"))).toBe(search)
  })
})
