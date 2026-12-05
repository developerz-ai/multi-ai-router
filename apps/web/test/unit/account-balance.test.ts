import { describe, expect, test } from "bun:test"
import { describeBalance, formatMoney } from "../../src/lib/account-balance"

/** The balance line: "unknown" wherever nothing was read, never a zero, and a stale reading says so. */

const NOW = Date.parse("2026-12-05T12:00:00.000Z")

describe("the balance line, failures first", () => {
  test("a provider with no balance API, and an older API, read as unknown", () => {
    expect(describeBalance({ kind: "unsupported" }, NOW).text).toBe("unknown")
    expect(describeBalance(undefined, NOW).text).toBe("unknown")
  })

  test("a capable account with no reading is unknown, never $0.00", () => {
    const line = describeBalance({ kind: "unknown" }, NOW)
    expect(line.text).toBe("unknown")
  })

  test("a stale reading is marked stale beside its age", () => {
    const line = describeBalance(
      {
        kind: "read",
        amounts: [{ currency: "USD", available: 4 }],
        fetchedAt: "2026-12-05T09:00:00.000Z",
        stale: true,
      },
      NOW,
    )
    expect(line).toMatchObject({ text: "$4.00 left · stale, 3h ago", stale: true })
  })

  test("an unknown currency code still renders, as the amount and its code", () => {
    expect(formatMoney(3.5, "credits")).toBe("3.50 credits")
  })
})

describe("the balance line", () => {
  test("every currency the provider states, in its own money", () => {
    const line = describeBalance(
      {
        kind: "read",
        amounts: [
          { currency: "CNY", available: 110 },
          { currency: "USD", available: 74.75 },
        ],
        fetchedAt: "2026-12-05T11:55:00.000Z",
        stale: false,
      },
      NOW,
    )
    expect(line.text).toBe("CN¥110.00 · $74.75 left · 5m ago")
    expect(line.stale).toBe(false)
  })
})
