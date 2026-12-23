import { afterEach, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { UsageChartPoint } from "../../src/lib/api/usage"
import { UsageChart } from "../../src/routes/usage/UsageChart"

const zone = process.env.TZ
afterEach(() => {
  process.env.TZ = zone ?? "Etc/UTC"
})

const DAYS: readonly UsageChartPoint[] = [
  { at: "2026-11-16T00:00:00.000Z", requests: 3, attempts: 4, errors: 1 },
  { at: "2026-11-17T00:00:00.000Z", requests: 0, attempts: 0, errors: 0 },
  { at: "2026-11-18T00:00:00.000Z", requests: 1200, attempts: 1250, errors: 0 },
]

function chart(run: (root: HTMLElement) => void): void {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(() => <UsageChart bucket="day" points={DAYS} />, root)
  try {
    run(root)
  } finally {
    dispose()
    root.remove()
  }
}

test("a day bucket carries its own UTC date for a viewer west of Greenwich", () => {
  process.env.TZ = "America/New_York"
  expect(new Date("2026-11-18T00:00:00.000Z").getDate()).toBe(17)
  chart((root) => {
    const ticks = root.querySelector("[class*=axis]")?.textContent ?? ""
    expect(ticks).toContain("Nov 16")
    expect(ticks).toContain("Nov 18")
    expect(root.textContent).not.toContain("Nov 15")
  })
})

test("the plotted counts are readable as a table, not only as lines", () => {
  chart((root) => {
    const table = root.querySelector("table")
    expect([...(table?.querySelectorAll("thead th") ?? [])].map((th) => th.textContent)).toEqual([
      "Bucket",
      "Requests",
      "Attempts",
      "Errors",
    ])
    const rows = [...(table?.querySelectorAll("tbody tr") ?? [])].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    )
    expect(rows).toHaveLength(3)
    expect(rows[0]?.slice(1)).toEqual(["3", "4", "1"])
    expect(rows[2]?.[0]).toContain("Nov 18")
  })
})
