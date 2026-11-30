import { describe, expect, test } from "bun:test"
import { windowLane } from "../../src/lib/account-window-lane"
import type { QuotaWindowView } from "../../src/lib/api/types"
import { axisPosition as onAxis } from "../../src/lib/time-axis"

const HOUR = 3_600_000
const NOW = Date.parse("2026-07-26T08:00:00.000Z")
const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString()
const axisPosition = (atMs: number, nowMs: number) => onAxis(atMs, nowMs, "zoom")
const NOW_POSITION = axisPosition(NOW, NOW)

function window(overrides: Partial<QuotaWindowView>): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.5,
    utilizationSource: "provider-reported",
    resetsAt: at(2),
    resetSource: "provider-reported",
    lastCheckedAt: at(0),
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

describe("windowLane", () => {
  test("a 5h window is drawn from when it opened to its reset, filled by use, then fresh", () => {
    const lane = windowLane(window({}), "active", NOW)
    expect(lane.start).toBeCloseTo(axisPosition(NOW - 3 * HOUR, NOW), 10)
    expect(lane.end).toBeCloseTo(axisPosition(NOW + 2 * HOUR, NOW), 10)
    expect(lane.fill).toBeCloseTo(lane.start + (lane.end - lane.start) * 0.5, 10)
    expect(lane.tick).toBe(true)
    expect(lane.freshEnd).toBeCloseTo(axisPosition(NOW + 7 * HOUR, NOW), 10)
    expect(lane.resetsAtMs).toBe(NOW + 2 * HOUR)
  })

  test("an estimated reset is flagged so the label can prefix ~", () => {
    expect(windowLane(window({ resetSource: "estimated" }), "active", NOW).estimated).toBe(true)
    expect(windowLane(window({}), "active", NOW).estimated).toBe(false)
  })

  test("an exhausted account draws no reset tick and no fresh segment: no clock fixes it", () => {
    const lane = windowLane(window({ spent: true, utilization: 1 }), "exhausted", NOW)
    expect(lane.tick).toBe(false)
    expect(lane.freshEnd).toBeNull()
    expect(lane.resetsAtMs).toBeNull()
    expect(lane.end).toBe(1)
  })

  test("an unknown reset ends the bar at now with no tick and no instant", () => {
    const lane = windowLane(window({ resetSource: "unknown", resetsAt: null }), "active", NOW)
    expect(lane.end).toBeCloseTo(NOW_POSITION, 10)
    expect(lane.tick).toBe(false)
    expect(lane.resetsAtMs).toBeNull()
  })

  test("no reading fills nothing and says so", () => {
    const lane = windowLane(window({ utilization: null }), "active", NOW)
    expect(lane.fill).toBe(lane.start)
    expect(lane.unread).toBe(true)
  })

  test("the same reset lands at the same place on every card", () => {
    const a = windowLane(window({ window: "seven_day", resetsAt: at(30) }), "active", NOW)
    const b = windowLane(window({ window: "seven_day_opus", resetsAt: at(30) }), "active", NOW)
    expect(a.end).toBe(b.end)
  })

  test("a reset outside the axis draws no tick — never one pinned to the card's edge", () => {
    const far = windowLane(window({ window: "seven_day", resetsAt: at(9 * 24) }), "active", NOW)
    expect(far.tick).toBe(false)
    expect(far.end).toBe(1)
    expect(far.resetsAtMs).toBe(NOW + 9 * 24 * HOUR)
    const elapsed = windowLane(window({ resetsAt: at(-3) }), "active", NOW)
    expect(elapsed.tick).toBe(false)
  })

  test("a spent window past its estimated reset keeps its tick but draws nothing fresh: it still blocks", () => {
    const overdue = windowLane(
      window({ spent: true, utilization: 1, resetsAt: at(-1), resetSource: "estimated" }),
      "active",
      NOW,
    )
    expect(overdue.tick).toBe(true)
    expect(overdue.freshEnd).toBeNull()
    const cleared = windowLane(window({ resetsAt: at(-1) }), "active", NOW)
    expect(cleared.freshEnd).not.toBeNull()
  })
})

describe("review #585: an elapsed unspent reading", () => {
  test("is stale: the window it describes is over", () => {
    expect(windowLane(window({ resetsAt: at(-1), utilization: 0.9 }), "active", NOW).stale).toBe(
      true,
    )
    expect(windowLane(window({}), "active", NOW).stale).toBe(false)
  })

  test("a spent window past its reset is not stale: it still blocks until a fresh snapshot", () => {
    expect(windowLane(window({ resetsAt: at(-1), spent: true }), "active", NOW).stale).toBe(false)
  })

  test("an exhausted account's readings are never called stale: no refresh is coming", () => {
    expect(windowLane(window({ resetsAt: at(-1) }), "exhausted", NOW).stale).toBe(false)
  })
})
