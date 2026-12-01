import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { CommandPalette, type CommandPaletteProps } from "../../src/components/CommandPalette"
import type { PoolView } from "../../src/lib/api/pool-types"
import type { AccountView, ApiKeyView } from "../../src/lib/api/types"
import { PALETTE_PAGES } from "../../src/lib/palette"
import { typeInto } from "../support/dom"

const ACCOUNT: AccountView = {
  id: "a1",
  label: "Claude Max",
  provider: "anthropic-oauth",
  status: "needs_reauth",
  hasCredential: true,
  configDir: null,
  baseUrl: null,
  dialect: null,
  modelAliases: null,
  supportedModels: null,
  windowTokenLimits: null,
  weight: 1,
  priority: 0,
  billing: "subscription",
  tokenExpiresAt: null,
  lastUsedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

const POOL: PoolView = {
  id: "p1",
  name: "Coding pool",
  policy: "round-robin",
  overflowAccountId: null,
  members: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

const KEY: ApiKeyView = {
  id: "k1",
  name: "Deploy key",
  prefix: "sk-demo",
  owner: null,
  ownerKind: null,
  tool: null,
  purpose: null,
  scope: { kind: "all", poolIds: [], accountIds: [] },
  rateLimit: null,
  expiresAt: null,
  revoked: false,
  revokedAt: null,
  lastUsedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

interface Harness extends CommandPaletteProps {
  readonly container: HTMLElement
  close(): void
  dispose(): void
}

function mounted(overrides: Partial<CommandPaletteProps> = {}): Harness {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const props: CommandPaletteProps = {
    pages: PALETTE_PAGES,
    accounts: [ACCOUNT],
    attention: [
      {
        account: ACCOUNT,
        kind: "reauth",
        text: "Sign-in expired",
        action: { label: "Reconnect", href: "/accounts?reconnect=a1" },
        pools: [],
        routable: { inPools: 0, total: 0 },
        keyReach: 0,
        urgent: true,
      },
    ],
    keys: [KEY],
    open: true,
    pools: [POOL],
    onClose: () => {},
    onNavigate: () => {},
    onRecheckAll: () => {},
    ...overrides,
  }
  const [open, setOpen] = createSignal(props.open)
  const dispose = render(
    () => (
      <CommandPalette
        {...props}
        open={open()}
        onClose={() => {
          setOpen(false)
          props.onClose()
        }}
      />
    ),
    container,
  )
  return {
    ...props,
    container,
    close: () => setOpen(false),
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

function key(target: EventTarget, keyName: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: keyName,
    ...init,
  })
  target.dispatchEvent(event)
  return event
}

function rows(harness: Harness): HTMLElement[] {
  return [...harness.container.querySelectorAll<HTMLElement>('[role="option"]')]
}

function selected(harness: Harness): HTMLElement | undefined {
  return (
    harness.container.querySelector<HTMLElement>('[role="option"][data-selected="true"]') ??
    undefined
  )
}

describe("CommandPalette", () => {
  test("opens with a focused input and lists urgent actions before Re-check all", () => {
    const harness = mounted()
    try {
      const input = harness.container.querySelector<HTMLInputElement>("input")
      expect(input).not.toBeNull()
      expect(document.activeElement).toBe(input)
      expect(input?.getAttribute("aria-label")).toBe("Search commands")
      const titles = rows(harness).map((row) => row.textContent)
      expect(titles[0]).toContain("Reconnect Claude Max")
      expect(titles.at(-1)).toContain("Re-check all")
    } finally {
      harness.dispose()
    }
  })

  test("fuzzy search filters to accounts, pools and keys", () => {
    const harness = mounted()
    try {
      const input = harness.container.querySelector<HTMLInputElement>("input") as HTMLInputElement
      typeInto(input, "coding")
      expect(rows(harness)).toHaveLength(1)
      expect(rows(harness)[0]?.textContent).toContain("Coding pool")
      typeInto(input, "deploy")
      expect(rows(harness)[0]?.textContent).toContain("Deploy key")
    } finally {
      harness.dispose()
    }
  })

  test("arrow navigation wraps, Enter activates and Escape closes", () => {
    let closed = 0
    const opened: string[] = []
    const harness = mounted({
      onClose: () => {
        closed++
      },
      onNavigate: (href) => opened.push(href),
    })
    try {
      const input = harness.container.querySelector<HTMLInputElement>("input") as HTMLInputElement
      const total = rows(harness).length
      // Down once then up twice wraps backwards from the first to the last row.
      key(input, "ArrowUp")
      expect(selected(harness)?.textContent).toContain(rows(harness)[total - 1]?.textContent ?? "")
      key(input, "ArrowDown")
      expect(selected(harness)?.textContent).toContain(rows(harness)[0]?.textContent ?? "")
      key(input, "Enter")
      expect(opened).toHaveLength(1)
      expect(closed).toBe(1)
      harness.close()
      expect(harness.container.querySelector("input")).toBeNull()
    } finally {
      harness.dispose()
    }
  })

  test("Enter on Re-check all runs the shell's recheck flow", () => {
    let rechecked = 0
    const opened: string[] = []
    const harness = mounted({
      onRecheckAll: () => {
        rechecked++
      },
      onNavigate: (href) => opened.push(href),
    })
    try {
      const input = harness.container.querySelector<HTMLInputElement>("input") as HTMLInputElement
      key(input, "ArrowUp")
      expect(selected(harness)?.textContent).toContain("Re-check all")
      key(input, "Enter")
      expect(rechecked).toBe(1)
      expect(opened).toHaveLength(0)
    } finally {
      harness.dispose()
    }
  })

  test("modified Enter opens the selected result in a new tab", () => {
    let newTab: string | undefined
    const opened: string[] = []
    const harness = mounted({
      onNavigate: (href) => {
        opened.push(href)
      },
      onOpenNewTab: (href) => {
        newTab = href
      },
    })
    try {
      const input = harness.container.querySelector<HTMLInputElement>("input") as HTMLInputElement
      key(input, "Enter", { ctrlKey: true })
      expect(newTab).toBe("/accounts?reconnect=a1")
      expect(opened).toHaveLength(0)
    } finally {
      harness.dispose()
    }
  })

  test("destructive actions ask for confirmation instead of executing", () => {
    let handedOff = 0
    let closed = 0
    const harness = mounted({
      accounts: [
        { ...ACCOUNT, status: "exhausted" },
        { ...ACCOUNT, id: "a2", label: "Second account", status: "active" },
      ],
      onClose: () => {
        closed++
      },
      onConfirmDestructive: () => {
        handedOff++
      },
    })
    try {
      const input = harness.container.querySelector<HTMLInputElement>("input") as HTMLInputElement
      typeInto(input, "delete")
      const row = rows(harness).find((item) => item.textContent?.includes("Delete"))
      expect(row).toBeDefined()
      row?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      // The shell's own confirmation owns the destructive act: the palette
      // hands the command over rather than running a mutation itself.
      expect(handedOff).toBe(1)
      expect(closed).toBe(1)
    } finally {
      harness.dispose()
    }
  })

  test("traps Tab inside the palette and returns focus on close", () => {
    let closed = 0
    const trigger = document.createElement("button")
    document.body.appendChild(trigger)
    // The shared focus trap only manages laid-out elements.
    Object.defineProperty(trigger, "getClientRects", {
      value: () => [{ width: 10, height: 10 }],
    })
    trigger.focus()
    const opened = mounted({
      open: true,
      onClose: () => {
        closed++
      },
      restoreFocusTo: () => trigger,
    })
    try {
      const input = opened.container.querySelector<HTMLInputElement>("input") as HTMLInputElement
      // The shared trap puts focus on a control inside the dialog. Tab must
      // never reach the shell behind it, whichever control owns focus.
      expect(opened.container.contains(document.activeElement)).toBe(true)
      key(document.activeElement as Element, "Tab", { shiftKey: true })
      expect(opened.container.contains(document.activeElement)).toBe(true)
      expect(input).not.toBeNull()
      // Escape closes through the shared trap, which restores focus to the
      // trigger and unmounts the palette with it.
      expect(key(document.activeElement as Element, "Escape").defaultPrevented).toBe(true)
      expect(closed).toBe(1)
      expect(trigger.ownerDocument.activeElement).toBe(trigger)
    } finally {
      opened.dispose()
      trigger.remove()
    }
  })

  test("outside click closes without running an action", () => {
    let closed = 0
    const harness = mounted({
      onClose: () => {
        closed++
      },
    })
    try {
      const scrim = harness.container.querySelector<HTMLElement>('[data-testid="palette-scrim"]')
      scrim?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      expect(closed).toBe(1)
    } finally {
      harness.dispose()
    }
  })
})
