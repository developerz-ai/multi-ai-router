import { describe, expect, test } from "bun:test"
import type { QuotaWindowView } from "../../src/lib/api/types"
import { bindingCapacity, CAPACITY_LOW, chipSummary } from "../../src/lib/pool-capacity"

const NOW = Date.parse("2026-11-30T12:00:00.000Z")
const RESET = "2026-12-05T13:34:00.000Z"

function window(overrides: Partial<QuotaWindowView>): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: null,
    utilizationSource: "continuous",
    resetsAt: RESET,
    resetSource: "provider-reported",
    lastCheckedAt: "2026-11-30T11:59:00.000Z",
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

describe("bindingCapacity — the window that runs out first", () => {
  test("the fullest window binds, and the fill is what it has left", () => {
    const capacity = bindingCapacity(
      [
        window({ window: "five_hour", utilization: 0.2 }),
        window({ window: "seven_day_opus", utilization: 0.57 }),
      ],
      NOW,
    )
    expect(capacity?.window).toBe("seven_day_opus")
    expect(capacity?.left).toBeCloseTo(0.43)
    expect(capacity?.low).toBe(false)
  })

  test("a spent window binds at zero, whatever its stale reading says", () => {
    const capacity = bindingCapacity(
      [
        window({ window: "five_hour", utilization: 0.9 }),
        window({ window: "seven_day", utilization: 0.4, spent: true }),
      ],
      NOW,
    )
    expect(capacity?.window).toBe("seven_day")
    expect(capacity?.left).toBe(0)
    expect(capacity?.low).toBe(true)
  })

  test("overage never binds: it is the paid allowance beyond the windows", () => {
    const capacity = bindingCapacity(
      [
        window({ window: "five_hour", utilization: 0.3 }),
        window({ window: "overage", utilization: 0.99 }),
      ],
      NOW,
    )
    expect(capacity?.window).toBe("five_hour")
  })

  test("the router's own measurement counts where the provider said nothing", () => {
    const capacity = bindingCapacity([window({ tokensUsed: 750, tokenLimit: 1000 })], NOW)
    expect(capacity?.left).toBeCloseTo(0.25)
  })

  test("an expired reading never binds: the window it describes has refilled", () => {
    const capacity = bindingCapacity(
      [
        window({ window: "five_hour", utilization: 0.9, resetsAt: "2026-11-30T11:00:00.000Z" }),
        window({ window: "seven_day", utilization: 0.2 }),
      ],
      NOW,
    )
    expect(capacity?.window).toBe("seven_day")
    expect(capacity?.left).toBeCloseTo(0.8)
  })

  test("a spent window whose reset has passed no longer binds at zero", () => {
    const capacity = bindingCapacity(
      [
        window({
          window: "five_hour",
          utilization: 1,
          spent: true,
          resetsAt: "2026-11-30T11:59:00.000Z",
        }),
        window({ window: "seven_day", utilization: 0.4 }),
      ],
      NOW,
    )
    expect(capacity?.window).toBe("seven_day")
  })

  test("no reading anywhere is no capacity figure, not a full bar", () => {
    expect(bindingCapacity([window({})], NOW)).toBeNull()
    expect(bindingCapacity([], NOW)).toBeNull()
  })

  test("amber edge boundary: exactly 15% left is not low, just under it is", () => {
    expect(CAPACITY_LOW).toBe(0.15)
    expect(bindingCapacity([window({ utilization: 0.85 })], NOW)?.low).toBe(false)
    expect(bindingCapacity([window({ utilization: 0.851 })], NOW)?.low).toBe(true)
  })
})

describe("chipSummary — the one line under the name", () => {
  const formatAt = (ms: number) => new Date(ms).toISOString()

  test("active: what is left and when the binding window resets; reported stays silent", () => {
    const summary = chipSummary(
      { status: "active", resetsAt: null, resetSource: "unknown" },
      [window({ window: "seven_day_opus", utilization: 0.57 })],
      NOW,
      formatAt,
    )
    expect(summary.state).toBe("active")
    expect(summary.fill).toBeCloseTo(0.43)
    expect(summary.line).toBe(`43% left · 7d Opus resets ${RESET}`)
  })

  test("an estimated reset is written out", () => {
    const summary = chipSummary(
      { status: "active", resetsAt: null, resetSource: "unknown" },
      [window({ utilization: 0.5, resetSource: "estimated" })],
      NOW,
      formatAt,
    )
    expect(summary.line).toBe(`50% left · 5h resets ${RESET} (estimated)`)
  })

  test("an unknown reset says so", () => {
    const summary = chipSummary(
      { status: "active", resetsAt: null, resetSource: "unknown" },
      [window({ utilization: 0.5, resetSource: "unknown", resetsAt: null })],
      NOW,
      formatAt,
    )
    expect(summary.line).toBe("50% left · 5h reset unknown")
  })

  test("cooling: back in a countdown", () => {
    const summary = chipSummary(
      { status: "cooling_down", resetsAt: "2026-11-30T14:09:00.000Z", resetSource: "estimated" },
      [],
      NOW,
      formatAt,
    )
    expect(summary.state).toBe("cooling")
    expect(summary.line).toBe("back 2h 9m")
  })

  test("exhausted: needs top-up and never a time, even with a stored reset", () => {
    const summary = chipSummary(
      {
        status: "exhausted",
        resetsAt: "2026-11-30T14:09:00.000Z",
        resetSource: "provider-reported",
      },
      [window({ utilization: 1, spent: true })],
      NOW,
      formatAt,
    )
    expect(summary.state).toBe("exhausted")
    expect(summary.line).toBe("needs top-up")
    expect(summary.line).not.toMatch(/\d/)
  })

  test("needs_reauth: reconnect", () => {
    const summary = chipSummary(
      { status: "needs_reauth", resetsAt: null, resetSource: "unknown" },
      [],
      NOW,
      formatAt,
    )
    expect(summary.state).toBe("reauth")
    expect(summary.line).toBe("reconnect")
  })

  test("no quota reading on an active account says so instead of drawing a full bar", () => {
    const summary = chipSummary(
      { status: "active", resetsAt: null, resetSource: "unknown" },
      [],
      NOW,
      formatAt,
    )
    expect(summary.fill).toBeNull()
    expect(summary.line).toBe("no quota reading")
  })
})
