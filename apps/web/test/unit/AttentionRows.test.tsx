import { describe, expect, test } from "bun:test"
import { createRouter, memoryHistory } from "@solidjs/router"
import { createSignal } from "solid-js"
import { render } from "@solidjs/web"
import type { AccountView } from "../../src/lib/api/types"
import { attentionRows } from "../../src/lib/overview-attention"
import { AttentionRows } from "../../src/routes/overview/AttentionRows"
import { fleetAccount, NOW } from "../support/overview-fleet"

function mount(accounts: readonly AccountView[], run: (root: HTMLElement) => void): void {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const Router = createRouter({
    history: memoryHistory(),
    routes: [
      {
        path: "/",
        component: () => <AttentionRows rows={attentionRows(accounts, NOW)} />,
      },
    ],
  })
  const dispose = render(
    () => <Router>{(props) => props.children}</Router>,
    root,
  )
  try {
    run(root)
  } finally {
    dispose()
    root.remove()
  }
}

describe("AttentionRows", () => {
  test("a reauth row offers Reconnect, linked to that account", () => {
    mount([fleetAccount({ id: "r1", label: "alpha", status: "needs_reauth" })], (root) => {
      const link = root.querySelector("a")
      expect(link?.textContent).toBe("Reconnect alpha")
      expect(link?.getAttribute("href")).toBe("/accounts?reconnect=r1")
      expect(root.textContent).toContain("login expired")
    })
  })

  test("a focused action stays on its own account when a row above is removed or inserted", () => {
    const a = fleetAccount({ id: "a", label: "alpha", status: "needs_reauth" })
    const b = fleetAccount({ id: "b", label: "bravo", status: "needs_reauth" })
    const c = fleetAccount({ id: "c", label: "charlie", status: "exhausted" })
    const root = document.createElement("div")
    document.body.appendChild(root)
    const [fleet, setFleet] = createSignal<readonly AccountView[]>([a, b, c])
    const Router = createRouter({ routes: [{ path: "/", component: () => <AttentionRows rows={attentionRows(fleet(), NOW)} /> }], history: memoryHistory() })
    const dispose = render(
      () => (
        <Router>{(props) => props.children}</Router>
      ),
      root,
    )
    const linkFor = (label: string) =>
      [...root.querySelectorAll("a")].find((link) => link.textContent?.includes(label))
    try {
      const focused = linkFor("bravo")
      focused?.focus()
      expect(document.activeElement).toBe(focused ?? null)

      setFleet([{ ...b }, { ...c }])
      expect(document.activeElement).toBe(focused ?? null)
      expect(focused?.textContent).toContain("bravo")
      expect(focused?.getAttribute("href")).toBe("/accounts?reconnect=b")

      const delta = fleetAccount({ id: "d", label: "delta", status: "needs_reauth" })
      setFleet([delta, { ...b }, { ...c }])
      expect(document.activeElement).toBe(focused ?? null)
      expect(focused?.textContent).toContain("bravo")
      expect(focused?.getAttribute("href")).toBe("/accounts?reconnect=b")
    } finally {
      dispose()
      root.remove()
    }
  })

  test("an exhausted row is red, offers Top up, says the re-check follows paying, and prints no time", () => {
    mount([fleetAccount({ id: "x1", label: "broke", status: "exhausted" })], (root) => {
      const row = root.querySelector("li")
      expect(row?.className).toContain("urgent")
      expect(row?.textContent).toContain("needs top-up")
      expect(row?.querySelector("a")?.textContent).toBe("Top up broke: re-check after paying")
      expect(row?.textContent).not.toContain("Re-check")
      expect(row?.textContent).not.toMatch(/\d|in \d|ago/)
    })
  })

  test("renders nothing when nothing needs a person", () => {
    mount([fleetAccount(), fleetAccount({ status: "cooling_down" })], (root) => {
      expect(root.querySelector("ul")).toBeNull()
    })
  })
})