import { describe, expect, test } from "bun:test"
import type { QuotaWindowView } from "../../src/lib/api/types"
import { liveWindows } from "../../src/lib/window-liveness"

const HOUR = 3_600_000
const NOW = Date.parse("2026-07-26T08:00:00.000Z")
const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString()

function window(overrides: Partial<QuotaWindowView>): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.4,
    utilizationSource: "provider-reported",
    resetsAt: at(1),
    resetSource: "provider-reported",
    lastCheckedAt: at(-1),
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

describe("liveWindows", () => {
  test("drops a reading whose known reset has passed: it describes a window that is over", () => {
    const over = window({ utilization: 0.9, resetsAt: at(-1) })
    const live = window({ window: "seven_day", resetsAt: at(30) })
    expect(liveWindows([over, live], NOW)).toEqual([live])
  })

  test("a reset exactly at now is over", () => {
    expect(liveWindows([window({ resetsAt: at(0) })], NOW)).toEqual([])
  })

  test("keeps a server-reported spent window until a fresh snapshot clears it", () => {
    const spent = window({ spent: true, utilization: 1, resetsAt: at(-1) })
    expect(liveWindows([spent], NOW)).toEqual([spent])
  })

  test("keeps windows with no known reset: unknown or unparseable is not elapsed", () => {
    const unknown = window({ resetSource: "unknown", resetsAt: at(-1) })
    const none = window({ resetsAt: null })
    const garbled = window({ resetsAt: "not a date" })
    expect(liveWindows([unknown, none, garbled], NOW)).toEqual([unknown, none, garbled])
  })
})
