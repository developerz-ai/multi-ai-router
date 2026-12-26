import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { AccountView, ProviderDescriptor } from "../../src/lib/api/types"
import AccountsRoute from "../../src/routes/AccountsRoute"

// The Accounts page at phone width (#593, #627): the route's own handlers, not an injected
// recorder. An out lane's Top up runs that account's re-check; its Reconnect opens that account's
// sign-in flow; the list's Reconnect all walks the gone logins through the guided sequence.

const originalFetch = globalThis.fetch
const originalMatchMedia = window.matchMedia
afterEach(() => {
  globalThis.fetch = originalFetch
  window.matchMedia = originalMatchMedia
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

const descriptor = (id: string, connectFlow: ProviderDescriptor["connectFlow"]) => ({
  id,
  transport: connectFlow === null ? "http" : "agent-sdk",
  authKind: connectFlow === null ? "api-key" : "oauth",
  nativeDialect: "anthropic",
  supportedDialects: ["anthropic"],
  requiresBaseUrl: false,
  requiresConfigDir: false,
  connectFlow,
  creatable: true,
  reason: null,
  defaultBilling: "metered",
  billingFixed: false,
})

function account(
  id: string,
  provider: AccountView["provider"],
  status: AccountView["status"],
): AccountView {
  return {
    id,
    label: `label-${id}`,
    provider,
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

/** Phone width: the sidebar query (and every other min-width query) does not match. */
function phoneWidth(): void {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

async function mountPhone(
  run: (container: HTMLElement, urls: string[]) => Promise<void>,
  providersDown = false,
) {
  phoneWidth()
  const urls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    urls.push(`${init?.method ?? "GET"} ${url}`)
    if (providersDown && url.includes("/providers"))
      return Response.json({ error: { message: "the router is down" } }, { status: 502 })
    let body: unknown = []
    if (url.includes("/usage")) body = { byAccount: [], byKey: [], byModel: [], bucket: "day" }
    else if (url.includes("/recheck")) body = { rechecked: true }
    else if (url.includes("/providers"))
      body = { providers: [descriptor("anthropic-oauth", "claude-cli"), descriptor("zai", null)] }
    else if (url.includes("/accounts"))
      body = [
        account("sub", "anthropic-oauth", "needs_reauth"),
        account("other", "anthropic-oauth", "needs_reauth"),
        account("broke", "zai", "exhausted"),
      ]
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
    await run(container, urls)
  } finally {
    dispose()
    client.clear()
    container.remove()
  }
}

const lanePress = (container: HTMLElement, label: string, words: string) => {
  const lane = [...container.querySelectorAll('[data-geometry="account-lane"]')].find((item) =>
    item.textContent?.includes(label),
  )
  const press = [...(lane?.querySelectorAll("button") ?? [])].find((b) =>
    b.textContent?.startsWith(words),
  )
  if (press === undefined) throw new Error(`no ${words} on ${label}'s lane`)
  return press
}

const dialogTitles = () =>
  [...document.querySelectorAll("dialog[open] h2, [role=dialog] h2")].map((h) => h.textContent)

test("phone: the list renders, not the grid, and no card is open", async () => {
  await mountPhone(async (container) => {
    expect(container.querySelector('[data-geometry="accounts-phone"]')).not.toBeNull()
    expect(container.querySelector('[data-geometry="account-card"]')).toBeNull()
  })
})

test("phone: an out lane's Top up runs that account's re-check", async () => {
  await mountPhone(async (container, urls) => {
    lanePress(container, "label-broke", "Top up").click()
    await settle()
    expect(urls.filter((url) => url.startsWith("POST"))).toEqual([
      expect.stringContaining("/accounts/broke/recheck"),
    ])
  })
})

test("phone: a dead login's Reconnect opens its sign-in flow", async () => {
  await mountPhone(async (container) => {
    expect(dialogTitles()).toEqual([])
    lanePress(container, "label-sub", "Reconnect").click()
    await settle()
    expect(dialogTitles()).toEqual(["Re-authorize account"])
    // Two sign-in-capable accounts are out: the open dialog names the pressed one, not the other.
    const dialog = document.querySelector("dialog[open], [role=dialog]")
    expect(dialog?.textContent).toContain("label-sub")
    expect(dialog?.textContent).not.toContain("label-other")
  })
})

test("phone: Reconnect never opens the key editor for a provider it could not read", async () => {
  await mountPhone(async (container) => {
    lanePress(container, "label-sub", "Reconnect").click()
    await settle()
    expect(dialogTitles()).toEqual(["Re-authorize account"])
    const dialog = document.querySelector("dialog[open], [role=dialog]")
    expect(dialog?.textContent).toContain("The provider list could not be loaded")
  }, true)
})

test("phone: Reconnect all walks the gone logins through the guided sequence", async () => {
  await mountPhone(async (container) => {
    const pair = container.querySelector("[data-reconnect-queues]")
    const all = [...(pair?.querySelectorAll("button") ?? [])]
    expect(all.map((b) => b.textContent)).toEqual(["Reconnect all (2)"])
    all[0]?.click()
    await settle()
    expect(dialogTitles()).toEqual(["Reconnect 1 of 2"])
  })
})
