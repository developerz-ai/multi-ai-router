import { describe, expect, test } from "bun:test"
import {
  lifetimeOptions,
  lifetimeSummary,
  lifetimeValue,
  readLifetime,
} from "../../src/lib/key-lifetime"

const labels = (defaultDays: number) => lifetimeOptions(defaultDays).map(({ label }) => label)

describe("how long a key from /connect lives", () => {
  test("a router whose own default is none of the usual lengths still offers it, in its place", () => {
    expect(labels(7)).toEqual(["7 days", "30 days", "90 days", "1 year", "Never"])
    expect(labels(120)).toEqual(["30 days", "90 days", "120 days", "1 year", "Never"])
  })

  test("the usual lengths, once each", () => {
    expect(labels(90)).toEqual(["30 days", "90 days", "1 year", "Never"])
  })

  test("every option is read back as what it says", () => {
    expect(lifetimeOptions(90).map(({ value }) => readLifetime(value))).toEqual([30, 90, 365, null])
    for (const lifetime of [1, 90, null])
      expect(readLifetime(lifetimeValue(lifetime))).toBe(lifetime)
  })

  test("said as the end of a sentence", () => {
    expect([1, 90, 365, null].map(lifetimeSummary)).toEqual([
      "for 1 day",
      "for 90 days",
      "for 1 year",
      "until you revoke it",
    ])
  })
})
