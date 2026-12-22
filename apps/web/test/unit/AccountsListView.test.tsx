import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import { ACCOUNT_VIEW_STORAGE_KEY } from "../../src/lib/account-view"
import type { AccountView } from "../../src/lib/api/types"
import AccountsRoute from "../../src/routes/AccountsRoute"
import { DomEvent } from "../support/solid-plugin"

// The Accounts page's View switch (#665), through the route's own state: Cards by default, List
// remembered across a reload, a blocked store falls back to Cards, a row opens the detail pane and
// gets focus back when it closes, and the phone list ignores the stored choice.

const originalFetch = globalThis.fetch
const originalMatchMedia = window.matchMedia
const realStorage = Object.getOwnPropertyDescriptor(window, "localStorage")
afterEach(() => {
  globalThis.fetch = originalFetch
  window.matchMedia = originalMatchMedia
  if (realStorage !== undefined) Object.defineProperty(window, "localStorage", realStorage)
  localStorage.removeItem(ACCOUNT_VIEW_STORAGE_KEY)
  history.replaceState(null, "", "/")
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

function account(id: string, status: AccountView["status"]): AccountView {
  return {
    id,
    label: `label-${id}`,
    provider: "zai",
    status,
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 1,
    priority: 0,
    billing: "metered",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-10-03T00:00:00Z",
    updatedAt: "2026-10-03T00:00:00Z",
  }
}

function width(wide: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: wide,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

async function mount(run: (container: HTMLElement) => Promise<void>, wide = true) {
  width(wide)
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    let body: unknown = []
    if (url.includes("/usage")) body = { byAccount: [], byKey: [], byModel: [], bucket: "day" }
    else if (url.includes("/providers")) body = { providers: [] }
    else if (url.includes("/accounts"))
      body = [account("one", "active"), account("two", "exhausted")]
    return Response.json(body)
  }) as typeof fetch
  const container = document.createElement("div")
  document.body.appendChild(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <AccountsRoute />
      </QueryClientProvider>
    ),
    container,
  )
  try {
    await settle()
    await run(container)
  } finally {
    dispose()
    client.clear()
    container.remove()
  }
}

const viewChip = (container: HTMLElement, name: string) => {
  const chip = [
    ...container.querySelectorAll<HTMLButtonElement>('fieldset[aria-label="View"] button'),
  ].find((button) => button.textContent?.trim() === name)
  if (chip === undefined) throw new Error(`no View chip ${name}`)
  return chip
}
const cards = (container: HTMLElement) =>
  container.querySelectorAll('[data-geometry="account-card"]').length
const rows = (container: HTMLElement) =>
  container.querySelectorAll('[data-geometry="account-row"]').length

test("Cards is the default; List replaces the cards and survives a reload", async () => {
  await mount(async (container) => {
    expect(viewChip(container, "Cards").getAttribute("aria-pressed")).toBe("true")
    expect(cards(container)).toBe(2)
    expect(rows(container)).toBe(0)
    viewChip(container, "List").click()
    expect(viewChip(container, "List").getAttribute("aria-pressed")).toBe("true")
    expect(rows(container)).toBe(2)
    expect(cards(container)).toBe(0)
  })
  expect(localStorage.getItem(ACCOUNT_VIEW_STORAGE_KEY)).toBe("list")
  await mount(async (container) => {
    expect(rows(container)).toBe(2)
    expect(viewChip(container, "List").getAttribute("aria-pressed")).toBe("true")
  })
})

test("a localStorage that throws renders Cards, and the switch still works for the visit", async () => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("blocked", "SecurityError")
    },
  })
  await mount(async (container) => {
    expect(cards(container)).toBe(2)
    viewChip(container, "List").click()
    expect(rows(container)).toBe(2)
  })
})

test("a row opens the detail pane and is selected; Escape closes it and focus returns", async () => {
  localStorage.setItem(ACCOUNT_VIEW_STORAGE_KEY, "list")
  await mount(async (container) => {
    const row = container.querySelector<HTMLElement>('[data-geometry="account-row"]')
    if (row === null) throw new Error("no row")
    row.click()
    await settle()
    expect(document.querySelector("[data-account-detail]")).not.toBeNull()
    expect(row.closest("li")?.dataset.selected).toBe("true")
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await settle()
    expect(document.querySelector("[data-account-detail]")).toBeNull()
    expect(document.activeElement === row).toBe(true)
    expect(row.closest("li")?.dataset.selected).toBeUndefined()
  })
})

test("phone width: no View switch, and the phone list renders whatever is stored", async () => {
  localStorage.setItem(ACCOUNT_VIEW_STORAGE_KEY, "list")
  await mount(async (container) => {
    expect(container.querySelector('fieldset[aria-label="View"]')).toBeNull()
    expect(container.querySelector('[data-geometry="accounts-phone"]')).not.toBeNull()
    expect(rows(container)).toBe(0)
  }, false)
})

/** A key press from wherever focus is, as a browser delivers it. Returns the event. */
function press(key: string, modifiers: Partial<KeyboardEventInit> = {}): Event {
  const event = new DomEvent("keydown", { bubbles: true, cancelable: true })
  for (const [name, value] of Object.entries({ key, ...modifiers }))
    Object.defineProperty(event, name, { value })
  ;(document.activeElement ?? document.body).dispatchEvent(event)
  return event
}

test("J and K move between cards; Ctrl+K and Cmd+K stay the browser's", async () => {
  await mount(async (container) => {
    const [first, second] = container.querySelectorAll<HTMLElement>("[data-card-id]")
    first?.focus()
    expect(press("j").defaultPrevented).toBe(true)
    expect(document.activeElement === second).toBe(true)
    for (const modifier of ["ctrlKey", "metaKey", "altKey"]) {
      expect(press("k", { [modifier]: true }).defaultPrevented).toBe(false)
      expect(document.activeElement === second).toBe(true)
    }
  })
})

test("J inside an open dialog leaves focus there", async () => {
  await mount(async () => {
    ;[...document.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "Add account")
      ?.click()
    await settle()
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (button) => button.textContent?.trim() === "Cancel",
    )
    cancel?.focus()
    press("j")
    expect(document.activeElement === cancel).toBe(true)
  })
})
