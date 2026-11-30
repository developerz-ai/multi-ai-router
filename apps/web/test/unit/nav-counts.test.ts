import { describe, expect, test } from "bun:test"
import type { AccountStatus } from "@multi-ai-router/core"
import { countFor, countLabel, navCounts } from "../../src/lib/nav-counts"

const accounts = (...statuses: AccountStatus[]) => statuses.map((status) => ({ status }))

describe("navCounts", () => {
  test("attention counts only what a person must clear: reauth and exhausted", () => {
    const counts = navCounts({
      accounts: accounts("active", "cooling_down", "exhausted", "needs_reauth", "disabled"),
      pools: [1, 2, 3],
      keys: [1, 2, 3, 4, 5],
    })
    expect(counts).toEqual({ attention: 2, accounts: 5, pools: 3, keys: 5 })
  })

  test("a list that has not loaded is unknown, not zero", () => {
    expect(navCounts({ accounts: undefined, pools: undefined, keys: [] })).toEqual({
      attention: undefined,
      accounts: undefined,
      pools: undefined,
      keys: 0,
    })
  })
})

describe("countFor", () => {
  const counts = { attention: 2, accounts: 10, pools: 3, keys: 5 }

  test("Overview carries the urgent count; the lists carry quiet totals", () => {
    expect(countFor("/", counts)).toEqual({ value: 2, urgent: true })
    expect(countFor("/accounts", counts)).toEqual({ value: 10, urgent: false })
    expect(countFor("/pools", counts)).toEqual({ value: 3, urgent: false })
    expect(countFor("/keys", counts)).toEqual({ value: 5, urgent: false })
    expect(countFor("/usage", counts)).toBeUndefined()
    expect(countFor("/settings", counts)).toBeUndefined()
  })

  test("no red zero when nothing needs a person", () => {
    expect(countFor("/", { ...counts, attention: 0 })).toBeUndefined()
  })

  test("an unknown count renders nothing", () => {
    expect(countFor("/accounts", { ...counts, accounts: undefined })).toBeUndefined()
  })
})

test("the screen reader hears what the number means", () => {
  expect(countLabel({ value: 2, urgent: true })).toBe(", 2 need attention")
  expect(countLabel({ value: 10, urgent: false })).toBe(", 10")
})
