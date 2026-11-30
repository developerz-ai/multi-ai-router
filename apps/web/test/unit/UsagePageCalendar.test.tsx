import { afterEach, describe, expect, test } from "bun:test"
import { mount, requests, resetUsagePage, settle, stub } from "../support/usage-page"
import { emptyHours } from "../support/usage-wire"

/**
 * The Usage page as a calendar (issue #564): four headline tiles, daily heatmaps whose every cell
 * names its date and value, the line chart when the window has no daily grain, and the folds.
 */

afterEach(resetUsagePage)

const day = (date: string, requests: number, errors: number, metered = "0", notional = "0") => ({
  at: `${date}T00:00:00.000Z`,
  requests,
  attempts: requests,
  errors,
  costMetered: metered,
  costNotional: notional,
})

// 2026-09-07 is a Monday.
const WEEK = [
  day("2026-09-07", 10, 0),
  day("2026-09-08", 12, 1),
  // Opposite rankings to Sep 10: less metered, more notional — the spend ramp must follow metered.
  day("2026-09-09", 4, 0, "0.50", "20.00"),
  day("2026-09-10", 390, 2, "2.60", "14.00"),
  day("2026-09-11", 30, 30),
]

const heatmap = (container: HTMLElement, title: string) =>
  Array.from(container.querySelectorAll("h3"))
    .find((heading) => heading.textContent === title)
    ?.closest("section")

const cellLabels = (container: HTMLElement, title: string) => {
  const card = heatmap(container, title)
  return Array.from(card?.querySelectorAll("button[aria-label]") ?? []).map((cell) =>
    cell.getAttribute("aria-label"),
  )
}

describe("Usage page calendar", () => {
  test("four headline tiles: requests with failover, spend apart, errors, latency", async () => {
    stub({ summary: { totals: { requests: 10_000, metered: "40.62", notional: "417.18" } } })
    const { container, dispose } = mount()
    try {
      await settle()
      const tiles = container.querySelector('[aria-label="Headline figures"]')
      const text = tiles?.textContent ?? ""
      expect(tiles?.children).toHaveLength(4)
      expect(text).toContain("10k attempts · +0.0% over requests")
      expect(text).toContain("Spend · never summed")
      expect(text).toContain("$40.62")
      expect(text).toContain("$417.18")
      // Never one figure: no rendered total of the two.
      expect(container.textContent).not.toContain("$457.80")
      expect(text).toContain("Error rate")
      expect(text).toContain("router p95 1 ms")
    } finally {
      dispose()
    }
  })

  test("requests and errors heatmaps label every day, and days outside the window are empty", async () => {
    stub({ summary: { series: WEEK } })
    const { container, dispose } = mount()
    try {
      await settle()
      const requestsCells = cellLabels(container, "Requests per day")
      expect(requestsCells).toHaveLength(7)
      expect(requestsCells).toContain("Thu Sep 10 · 390 requests")
      expect(requestsCells).toContain("Sat Sep 12 · outside the window")
      expect(cellLabels(container, "Errors per day")).toContain("Fri Sep 11 · 30 failed")

      const text = container.textContent ?? ""
      expect(text).toContain("Busiest day · Thu Sep 10 · 390")
      expect(text).toContain("Worst day · Fri Sep 11 · 30 failed")
      expect(text).toContain("446 requests")
    } finally {
      dispose()
    }
  })

  test("incomplete coverage labels the heatmaps incomplete and never claims a zero", async () => {
    const quiet = WEEK.map((point) => ({ ...point, errors: 0, costMetered: "0" }))
    stub({ summary: { series: quiet, incomplete: true } })
    const { container, dispose } = mount()
    try {
      await settle()
      const errors = heatmap(container, "Errors per day")?.textContent ?? ""
      expect(errors).toContain("Incomplete")
      expect(errors).not.toContain("No failures in this window")
      expect(errors).not.toMatch(/(^|[^\d])0 failed/)
      expect(errors).toContain("No failures recorded in the available history")
      const spend = heatmap(container, "Metered spend per day")?.textContent ?? ""
      expect(spend).toContain("Incomplete")
      expect(spend).not.toContain("No metered spend in this window")
    } finally {
      dispose()
    }
  })

  test("incomplete coverage keeps a recorded worst day, marked as a floor", async () => {
    stub({ summary: { series: WEEK, incomplete: true } })
    const { container, dispose } = mount()
    try {
      await settle()
      const errors = heatmap(container, "Errors per day")?.textContent ?? ""
      expect(errors).toContain("Worst day · Fri Sep 11 · 30 failed")
      expect(errors).toContain("Incomplete")
      expect(errors).toContain("at least 33 failed")
    } finally {
      dispose()
    }
  })

  test("metered spend per day levels on metered money and names notional beside it, never summed", async () => {
    stub({ summary: { series: WEEK } })
    const { container, dispose } = mount()
    try {
      await settle()
      expect(cellLabels(container, "Metered spend per day")).toContain(
        "Thu Sep 10 · $2.60 metered · $14.00 notional",
      )
      const card = heatmap(container, "Metered spend per day")
      expect(card?.textContent).toContain("$3.10 metered · $34.00 notional")
      expect(card?.textContent).toContain("Highest · Thu Sep 10 · $2.60")
      expect(container.textContent).not.toContain("$16.60")
      expect(container.textContent).not.toContain("$37.10")
      const level = (label: string) =>
        card?.querySelector(`button[aria-label^="${label}"]`)?.getAttribute("data-level")
      expect(level("Thu Sep 10")).toBe("4")
      expect(level("Wed Sep 9")).toBe("2")
      expect(container.querySelector('[aria-label="Headline figures"]')?.textContent).toContain(
        "estimated metered",
      )
    } finally {
      dispose()
    }
  })

  test("an hourly window hides the daily heatmaps and says why", async () => {
    stub({ summary: { bucket: "hour", series: [day("2026-09-10", 5, 0)] } })
    const { container, dispose } = mount("/usage?window=today")
    try {
      await settle()
      expect(container.textContent).not.toContain("Metered spend per day")
      expect(container.textContent).toContain("need one-day buckets")
    } finally {
      dispose()
    }
  })

  test("rate limits by UTC hour: every cell names weekday, hour and count", async () => {
    const byHour = emptyHours()
    const tuesday = byHour[1]
    if (tuesday === undefined) throw new Error("fixture")
    tuesday[14] = 3
    stub({ summary: { quotaExhaustedByHour: byHour } })
    const { container, dispose } = mount()
    try {
      await settle()
      const title = "When rate limits hit · 7 days by UTC hour"
      const labels = cellLabels(container, title)
      expect(labels).toHaveLength(168)
      expect(labels).toContain("Tue 14:00 UTC · 3 rate limited")
      const card = heatmap(container, title)
      expect(card?.textContent).toContain("Worst hour · Tue 14:00 UTC · 3")
      expect(card?.textContent).not.toContain("A floor")
    } finally {
      dispose()
    }
  })

  test("a partial window says the rate-limit hours are a floor", async () => {
    stub({ summary: { partial: true } })
    const { container, dispose } = mount()
    try {
      await settle()
      const card = heatmap(container, "When rate limits hit · 7 days by UTC hour")
      expect(card?.textContent).toContain("A floor")
      expect(card?.textContent).toContain(
        "No provider quota limits recorded in the retained attempts",
      )
      expect(card?.textContent).toContain("key limits")
    } finally {
      dispose()
    }
  })

  test("the grid is one tab stop that arrow keys walk, and the readout follows focus", async () => {
    stub({ summary: { series: WEEK } })
    const { container, dispose } = mount()
    try {
      await settle()
      const card = heatmap(container, "Requests per day")
      const stops = card?.querySelectorAll('button[tabindex="0"]')
      expect(stops).toHaveLength(1)
      const stop = stops?.[0] as HTMLButtonElement
      // The last day in the window holds the stop.
      expect(stop.getAttribute("aria-label")).toBe("Fri Sep 11 · 30 requests")

      stop.focus()
      stop.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
      await settle()
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Thu Sep 10 · 390 requests")
      expect(card?.textContent).toContain("Thu Sep 10 · 390 requests")
    } finally {
      dispose()
    }
  })

  test("an hourly window draws the line chart in the calendar's place", async () => {
    stub({ summary: { bucket: "hour", series: [day("2026-09-10", 5, 0)] } })
    const { container, dispose } = mount("/usage?window=today")
    try {
      await settle()
      expect(container.querySelector('[aria-label="Daily heatmaps"]')).toBeNull()
      expect(
        container.querySelector('[aria-label="Requests, attempts and errors over time"]'),
      ).not.toBeNull()
    } finally {
      dispose()
    }
  })

  test("with heatmaps drawn, the line chart is still on the page, under the fold", async () => {
    stub({ summary: { series: WEEK } })
    const { container, dispose } = mount()
    try {
      await settle()
      const chart = container.querySelector(
        '[aria-label="Requests, attempts and errors over time"]',
      )
      expect(chart?.closest("details")?.open).toBe(false)
    } finally {
      dispose()
    }
  })

  test("a daily window with an empty series draws one chart card and says there are no days", async () => {
    stub({ summary: {} })
    const { container, dispose } = mount()
    try {
      await settle()
      const charts = container.querySelectorAll(
        '[aria-label="Requests, attempts and errors over time"]',
      )
      expect(charts).toHaveLength(1)
      expect(container.textContent).toContain("no days to draw")
      expect(container.textContent).not.toContain("need one-day buckets")
    } finally {
      dispose()
    }
  })

  test("a deep link carrying a filter opens More, so what narrowed the view is visible", async () => {
    stub({ summary: {} })
    const { container, dispose } = mount("/usage?owner=alice")
    try {
      await settle()
      const more = Array.from(container.querySelectorAll("details")).find((el) =>
        el.querySelector("summary")?.textContent?.startsWith("More"),
      )
      expect(more?.open).toBe(true)
    } finally {
      dispose()
    }
  })

  test("the live feed is not polled until its fold is opened", async () => {
    stub({ summary: {} })
    const { container, dispose } = mount()
    try {
      await settle()
      const recent = () => requests.filter((url) => url.pathname.endsWith("/usage/recent"))
      expect(recent()).toHaveLength(0)

      const fold = Array.from(container.querySelectorAll("details")).find((el) =>
        el.querySelector("summary")?.textContent?.startsWith("Live request feed"),
      )
      if (fold === undefined) throw new Error("no live feed fold")
      // Setting `open` fires `toggle`, as a click on the summary would.
      fold.open = true
      await settle()
      expect(recent().length).toBeGreaterThan(0)
    } finally {
      dispose()
    }
  })
})
