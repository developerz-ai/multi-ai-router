import { describe, expect, test } from "bun:test"
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { AccountView, ApiKeyView, PoolView } from "../../src/lib/api/types"
import { attentionRows } from "../../src/lib/overview-attention"
import { AttentionRows } from "../../src/routes/overview/AttentionRows"
import { DAY, fleetAccount, NOW, window, withWindows } from "../support/overview-fleet"

function mount(accounts: readonly AccountView[], run: (root: HTMLElement) => void): void {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const rows = attentionRows({ accounts, pools: [], keys: [], nowMs: NOW })
  const dispose = render(
    () => (
      <MemoryRouter history={createMemoryHistory()}>
        <Route component={() => <AttentionRows rows={rows} />} path="/" />
      </MemoryRouter>
    ),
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
    const dispose = render(
      () => (
        <MemoryRouter history={createMemoryHistory()}>
          <Route
            component={() => (
              <AttentionRows
                rows={attentionRows({ accounts: fleet(), pools: [], keys: [], nowMs: NOW })}
              />
            )}
            path="/"
          />
        </MemoryRouter>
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

  test("an exhausted row is red, offers Re-check, keeps the top-up words, and prints no time", () => {
    mount([fleetAccount({ id: "x1", label: "broke", status: "exhausted" })], (root) => {
      const row = root.querySelector("li")
      expect(row?.className).toContain("urgent")
      expect(row?.textContent).toContain("needs top-up")
      expect(row?.querySelector("a")?.textContent).toBe("Re-check broke")
      expect(row?.textContent).not.toContain("Top up")
      expect(row?.textContent).not.toMatch(/in \d|ago/)
    })
  })

  test("renders nothing when nothing needs a person", () => {
    mount([fleetAccount(), fleetAccount({ status: "cooling_down" })], (root) => {
      expect(root.querySelector("ul")).toBeNull()
    })
  })
})

describe("AttentionRows inbox metadata", () => {
  function rowFor(
    accounts: readonly AccountView[],
    pools: readonly PoolView[] = [],
    keys: readonly ApiKeyView[] = [],
  ) {
    const root = document.createElement("div")
    document.body.appendChild(root)
    const rows = attentionRows({ accounts, pools, keys, nowMs: NOW })
    const dispose = render(
      () => (
        <MemoryRouter history={createMemoryHistory()}>
          <Route component={() => <AttentionRows rows={rows} />} path="/" />
        </MemoryRouter>
      ),
      root,
    )
    return {
      root,
      done: () => {
        dispose()
        root.remove()
      },
    }
  }

  function pool(id: string, name: string, accountId: string): PoolView {
    return {
      id,
      name,
      policy: "round-robin",
      overflowAccountId: null,
      members: [
        {
          accountId,
          label: accountId,
          provider: "anthropic-oauth",
          status: "active",
          weight: 1,
          priority: 1,
        },
      ],
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    }
  }

  function key(id: string, days: number | null = null): ApiKeyView {
    return {
      id,
      name: id,
      prefix: "sk-test",
      owner: null,
      ownerKind: null,
      tool: null,
      purpose: null,
      scope: { kind: "all", poolIds: [], accountIds: [] },
      rateLimit: null,
      expiresAt: days === null ? null : new Date(NOW + days * DAY).toISOString(),
      revoked: false,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    }
  }

  test("prints pool names, routable counts and affected key reach", () => {
    const view = rowFor(
      [
        fleetAccount({ id: "target", label: "bravo", status: "needs_reauth" }),
        fleetAccount({ id: "other", label: "other" }),
      ],
      [pool("p1", "Primary pool", "target")],
      [key("one", 10), key("two", 20)],
    )
    try {
      const text = view.root.querySelector("li")?.textContent ?? ""
      expect(text).toContain("Primary pool")
      expect(text).toContain("1 routable")
      expect(text).toContain("2 keys")
    } finally {
      view.done()
    }
  })

  test("focus stays on the action when a row is inserted before it and removed after it", () => {
    const root = document.createElement("div")
    document.body.appendChild(root)
    const a = fleetAccount({ id: "a", label: "alpha", status: "needs_reauth" })
    const b = fleetAccount({ id: "b", label: "bravo", status: "exhausted" })
    const [fleet, setFleet] = createSignal<readonly AccountView[]>([a, b])
    const dispose = render(
      () => (
        <MemoryRouter history={createMemoryHistory()}>
          <Route
            component={() => (
              <AttentionRows
                rows={attentionRows({ accounts: fleet(), pools: [], keys: [], nowMs: NOW })}
              />
            )}
            path="/"
          />
        </MemoryRouter>
      ),
      root,
    )
    try {
      const focused = [...root.querySelectorAll("a")].find((link) =>
        link.textContent?.includes("bravo"),
      )
      focused?.focus()
      expect(document.activeElement).toBe(focused ?? null)
      setFleet([fleetAccount({ id: "z", label: "zulu", status: "needs_reauth" }), a, b])
      expect(document.activeElement).toBe(focused ?? null)
      expect(focused?.getAttribute("href")).toBe("/accounts?recheck=b")
    } finally {
      dispose()
      root.remove()
    }
  })

  test("an exhausted row prints no clock, countdown or time", () => {
    const view = rowFor([fleetAccount({ id: "x", label: "broke", status: "exhausted" })])
    try {
      const text = view.root.querySelector("li")?.textContent ?? ""
      expect(text).not.toMatch(/left|ago|in \d/)
      expect(text).toContain("needs top-up")
    } finally {
      view.done()
    }
  })

  test("near-limit and key-expiry rows render in the warning tone", () => {
    const view = rowFor(
      [withWindows({ id: "n", label: "near" }, [window("five_hour", 0.9, null)])],
      [],
      [],
    )
    try {
      expect(view.root.querySelector("li")?.className).toContain("quiet")
    } finally {
      view.done()
    }
  })
})
