import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { PageHeader, type PageHeaderProps } from "../../src/components/PageHeader"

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
  test("a page's purpose is printed under its title, not hidden behind a button", () => {
    const { container, dispose } = mounted({
      title: "Overview",
      subtitle: "Fleet health at a glance.",
    })
    try {
      expect(container.querySelector("h1")?.textContent).toBe("Overview")
      expect(container.querySelector("p")?.textContent).toBe("Fleet health at a glance.")
      expect(container.querySelector("button")).toBeNull()
      expect(container.querySelector("[role=tooltip]")).toBeNull()
    } finally {
      dispose()
    }
  })

  test("the legacy `about` prop prints as the subtitle until every route moves to it", () => {
    const { container, dispose } = mounted({ title: "Keys", about: "Named and retrievable." })
    try {
      expect(container.querySelector("p")?.textContent).toBe("Named and retrievable.")
      expect(container.querySelector("button")).toBeNull()
    } finally {
      dispose()
    }
  })

  test("no subtitle, no empty paragraph", () => {
    const { container, dispose } = mounted({ title: "Usage" })
    try {
      expect(container.querySelector("p")).toBeNull()
    } finally {
      dispose()
    }
  })
})
