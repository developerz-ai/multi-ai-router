import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { InfoTip } from "../../src/components/InfoTip"
import { DomEvent } from "../support/solid-plugin"

function withMount(run: (container: HTMLElement) => void): void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => <InfoTip label="About Overview">Fleet health at a glance.</InfoTip>,
    container,
  )
  try {
    run(container)
  } finally {
    dispose()
    container.remove()
  }
}

const bubble = (container: HTMLElement) => container.querySelector<HTMLElement>("[role=tooltip]")
const button = (container: HTMLElement) => container.querySelector<HTMLButtonElement>("button")

describe("InfoTip", () => {
  test("the explanation is the button's description even while the bubble is closed", () => {
    withMount((container) => {
      const tip = bubble(container)
      expect(button(container)?.getAttribute("aria-label")).toBe("About Overview")
      expect(button(container)?.getAttribute("aria-describedby")).toBe(tip?.id ?? "missing")
      expect(tip?.textContent).toBe("Fleet health at a glance.")
      expect(tip?.dataset.open).toBe("false")
    })
  })

  test("opens on focus and closes on blur", () => {
    withMount((container) => {
      button(container)?.dispatchEvent(new DomEvent("focus"))
      expect(bubble(container)?.dataset.open).toBe("true")
      button(container)?.dispatchEvent(new DomEvent("blur"))
      expect(bubble(container)?.dataset.open).toBe("false")
    })
  })

  test("opens on hover and Escape closes it without the pointer leaving", () => {
    withMount((container) => {
      container.firstElementChild?.dispatchEvent(new DomEvent("mouseenter"))
      expect(bubble(container)?.dataset.open).toBe("true")
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
      expect(bubble(container)?.dataset.open).toBe("false")
    })
  })
})
