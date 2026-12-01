import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { HelpTip } from "../../src/components/HelpTip"
import { fire } from "../support/dom"

function mounted(): { readonly container: HTMLElement; dispose(): void } {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => <HelpTip label="About accounts">Upstream subscriptions and API keys.</HelpTip>,
    container,
  )
  return {
    container,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

function triggerOf(container: HTMLElement): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>("button")
  if (found === null) throw new Error("no help trigger")
  return found
}

function tooltipOf(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="tooltip"]')
}

describe("HelpTip", () => {
  test("a labeled trigger keeps its explanation associated but closed until asked", () => {
    const { container, dispose } = mounted()
    try {
      const trigger = triggerOf(container)
      expect(trigger.textContent?.trim()).toBe("About accounts")
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
      expect(tooltipOf(container)).toBeNull()
      expect(trigger.getAttribute("aria-describedby") === null).toBe(true)
    } finally {
      dispose()
    }
  })

  test("hover opens it and leaving the component closes it", () => {
    const { container, dispose } = mounted()
    try {
      const trigger = triggerOf(container)
      fire(trigger, "mouseenter")
      expect(tooltipOf(container)?.textContent).toBe("Upstream subscriptions and API keys.")
      expect(trigger.getAttribute("aria-expanded")).toBe("true")
      const describedBy = trigger.getAttribute("aria-describedby") ?? ""
      expect(describedBy.length).toBeGreaterThan(0)
      expect(container.querySelector(`#${describedBy}`)?.textContent).toBe(
        "Upstream subscriptions and API keys.",
      )

      fire(trigger, "mouseleave")
      expect(tooltipOf(container)).toBeNull()
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
    } finally {
      dispose()
    }
  })

  test("focus opens it for keyboard users and Escape closes it", () => {
    const { container, dispose } = mounted()
    try {
      const trigger = triggerOf(container)
      trigger.focus()
      expect(tooltipOf(container)).not.toBeNull()

      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      )
      expect(tooltipOf(container)).toBeNull()
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
    } finally {
      dispose()
    }
  })

  test("focus leaving the component closes it", () => {
    const { container, dispose } = mounted()
    try {
      const trigger = triggerOf(container)
      trigger.focus()
      expect(tooltipOf(container)).not.toBeNull()

      trigger.blur()
      expect(tooltipOf(container)).toBeNull()
    } finally {
      dispose()
    }
  })

  test("click opens it, and Escape closes the pinned open state", () => {
    const { container, dispose } = mounted()
    try {
      const trigger = triggerOf(container)
      trigger.click()
      expect(tooltipOf(container)).not.toBeNull()

      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      )
      expect(tooltipOf(container)).toBeNull()
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
    } finally {
      dispose()
    }
  })

  test("clicking toggles it for touch and pointer users", () => {
    const { container, dispose } = mounted()
    try {
      const trigger = triggerOf(container)
      trigger.click()
      expect(tooltipOf(container)).not.toBeNull()
      trigger.click()
      expect(tooltipOf(container)).toBeNull()
    } finally {
      dispose()
    }
  })
})
