import { describe, expect, test } from "bun:test"
import type { AccountStatus } from "@multi-ai-router/core"
import { attentionCount, countFor, countLabel } from "../../src/lib/nav-counts"

const accounts = (...statuses: AccountStatus[]) => statuses.map((status) => ({ status }))

describe("attentionCount", () => {
  test("counts only what a person must clear: reauth and exhausted", () => {
    expect(
      attentionCount(accounts("active", "cooling_down", "exhausted", "needs_reauth", "disabled")),
    ).toBe(2)
  })

  test("a list that has not loaded is unknown, not zero", () => {
    expect(attentionCount(undefined)).toBeUndefined()
  })
})

describe("countFor", () => {
  test("only Overview carries the count; the lists carry no totals", () => {
    expect(countFor("/", 2)).toBe(2)
    for (const path of ["/accounts", "/pools", "/keys", "/usage", "/settings"]) {
      expect(countFor(path, 2)).toBeUndefined()
    }
  })

  test("no red zero, and nothing while unknown", () => {
    expect(countFor("/", 0)).toBeUndefined()
    expect(countFor("/", undefined)).toBeUndefined()
  })
})

test("the screen reader hears what the number means", () => {
  expect(countLabel(2)).toBe(", 2 need attention")
})
