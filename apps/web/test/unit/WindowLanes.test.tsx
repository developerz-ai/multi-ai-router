import { expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { QuotaWindowView } from "../../src/lib/api/types"
import { WindowLanes } from "../../src/routes/accounts/WindowLanes"

const HOUR = 3_600_000
const NOW = Date.parse("2026-07-26T08:00:00.000Z")

function window(resetsAtMs: number): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.9,
    utilizationSource: "provider-reported",
    resetsAt: new Date(resetsAtMs).toISOString(),
    resetSource: "provider-reported",
    lastCheckedAt: new Date(NOW - 6 * HOUR).toISOString(),
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
  }
}

test("an unspent reading past its known reset is shown stale and dimmed, never as current use", () => {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const dispose = render(
    () => <WindowLanes nowMs={NOW} owner="acc" status="active" windows={[window(NOW - HOUR)]} />,
    root,
  )
  try {
    const row = root.querySelector("li")
    expect(row?.getAttribute("data-stale")).toBe("true")
    expect(row?.textContent).toContain("reading from before its reset · refreshing")
    expect(row?.textContent).not.toContain("reset due")
    const lane = root.querySelector("[role=img]")
    expect(lane?.getAttribute("aria-label")).toContain("reading from before its reset")
    expect(lane?.getAttribute("aria-label")).not.toMatch(/90% used/)
  } finally {
    dispose()
    root.remove()
  }
})

test("a live reading is not stale", () => {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const dispose = render(
    () => <WindowLanes nowMs={NOW} owner="acc" status="active" windows={[window(NOW + HOUR)]} />,
    root,
  )
  try {
    expect(root.querySelector("li")?.getAttribute("data-stale")).toBe("false")
    expect(root.textContent).not.toContain("refreshing")
  } finally {
    dispose()
    root.remove()
  }
})
