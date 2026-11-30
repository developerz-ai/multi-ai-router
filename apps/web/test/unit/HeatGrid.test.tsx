import { afterEach, describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { HeatGrid as Grid } from "../../src/lib/usage-heat-grid"
import { HeatGrid } from "../../src/routes/usage/HeatGrid"

/** The heat grid's focus: one tab stop that survives a refresh and a smaller grid. */

function grid(columns: number, value: number): Grid {
  return {
    columns: Array.from({ length: columns }, (_, column) => ({ mark: "", name: `c${column}` })),
    rows: ["Mon", "Tue"].map((name) => ({
      name,
      printed: true,
      cells: Array.from({ length: columns }, (_, column) => ({
        level: 1 as const,
        label: `${name} c${column} · ${value}`,
      })),
    })),
  }
}

let cleanup: (() => void) | undefined
afterEach(() => cleanup?.())

function mount(initial: Grid) {
  const [current, setCurrent] = createSignal(initial)
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => <HeatGrid grid={current()} hint="hint" labelledBy="heading" ramp="heat" />,
    container,
  )
  cleanup = () => {
    dispose()
    container.remove()
  }
  return { container, setCurrent }
}

const stops = (container: HTMLElement) => container.querySelectorAll('button[tabindex="0"]')
const cell = (container: HTMLElement, position: string) =>
  container.querySelector<HTMLButtonElement>(`[data-cell="${position}"]`)

describe("HeatGrid focus", () => {
  test("a refresh updates the focused cell in place: focus stays and arrows still walk", () => {
    const { container, setCurrent } = mount(grid(3, 1))
    const focused = cell(container, "0-1")
    focused?.focus()
    expect(document.activeElement).toBe(focused)

    setCurrent(grid(3, 2))

    expect(document.activeElement).toBe(focused)
    expect(focused?.getAttribute("aria-label")).toBe("Mon c1 · 2")
    focused?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Mon c2 · 2")
  })

  test("a grid that shrinks under the saved cell still has exactly one tab stop", () => {
    const { container, setCurrent } = mount(grid(5, 1))
    cell(container, "1-4")?.focus()

    setCurrent(grid(2, 1))

    expect(stops(container)).toHaveLength(1)
  })
})

describe("HeatGrid readout", () => {
  const readout = (container: HTMLElement) => container.querySelector("p")?.textContent

  test("a refresh that changes the focused cell's value updates the readout without refocus", () => {
    const { container, setCurrent } = mount(grid(3, 1))
    cell(container, "0-1")?.focus()
    expect(readout(container)).toBe("Mon c1 · 1")

    setCurrent(grid(3, 2))

    expect(readout(container)).toBe("Mon c1 · 2")
  })

  test("a hovered cell's readout follows a refresh too, and a cell gone falls back to the hint", () => {
    const { container, setCurrent } = mount(grid(5, 1))
    cell(container, "1-4")?.dispatchEvent(new MouseEvent("mouseenter"))
    expect(readout(container)).toBe("Tue c4 · 1")

    setCurrent(grid(5, 3))
    expect(readout(container)).toBe("Tue c4 · 3")

    setCurrent(grid(2, 3))
    expect(readout(container)).toBe("hint")
  })
})
