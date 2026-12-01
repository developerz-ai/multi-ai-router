import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { PageHeader, type PageHeaderProps } from "../../src/components/PageHeader"
import { fire } from "../support/dom"

function mounted(props: PageHeaderProps): { readonly container: HTMLElement; dispose(): void } {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(() => <PageHeader {...props} />, container)
  return {
    container,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

describe("PageHeader", () => {
  test("an explanation lives in a labeled help affordance, not a paragraph", () => {
    const { container, dispose } = mounted({
      help: "Fleet health at a glance.",
      title: "Overview",
    })
    try {
      expect(container.querySelector("h1")?.textContent).toBe("Overview")
      expect(container.querySelector("p")).toBeNull()
      const trigger = container.querySelector<HTMLButtonElement>("button")
      expect(trigger?.textContent?.trim()).toBe("About Overview")
      fire(trigger as HTMLButtonElement, "mouseenter")
      expect(container.querySelector('[role="tooltip"]')?.textContent).toBe(
        "Fleet health at a glance.",
      )
    } finally {
      dispose()
    }
  })

  test("the help trigger is keyboard reachable and closes on Escape and blur", () => {
    const { container, dispose } = mounted({ help: "How keys work.", title: "Keys" })
    try {
      const trigger = container.querySelector<HTMLButtonElement>("button")
      expect(trigger?.getAttribute("aria-expanded")).toBe("false")
      trigger?.dispatchEvent(new FocusEvent("focus"))
      expect(container.querySelector('[role="tooltip"]')).not.toBeNull()
      trigger?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      )
      expect(container.querySelector('[role="tooltip"]')).toBeNull()

      trigger?.dispatchEvent(new FocusEvent("focus"))
      expect(container.querySelector('[role="tooltip"]')).not.toBeNull()
      trigger?.dispatchEvent(new FocusEvent("blur"))
      expect(container.querySelector('[role="tooltip"]')).toBeNull()
    } finally {
      dispose()
    }
  })

  test("`subtitle` still compiles for old callers but prints no redundant paragraph", () => {
    const { container, dispose } = mounted({
      subtitle: "Named and retrievable.",
      title: "Keys",
    })
    try {
      expect(container.querySelector("h1")?.textContent).toBe("Keys")
      expect(container.querySelector("p")).toBeNull()
      expect(container.querySelector('[role="tooltip"]')).toBeNull()
    } finally {
      dispose()
    }
  })

  test("the legacy `about` prop is accepted but does not print a paragraph either", () => {
    const { container, dispose } = mounted({ about: "Named and retrievable.", title: "Keys" })
    try {
      expect(container.querySelector("p")).toBeNull()
      expect(container.querySelector('[role="tooltip"]')).toBeNull()
    } finally {
      dispose()
    }
  })

  test("no explanation, no affordance", () => {
    const { container, dispose } = mounted({ title: "Usage" })
    try {
      expect(container.querySelector("p")).toBeNull()
      expect(container.querySelector("button")).toBeNull()
    } finally {
      dispose()
    }
  })
})
