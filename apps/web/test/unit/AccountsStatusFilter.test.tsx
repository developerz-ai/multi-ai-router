import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { AccountView } from "../../src/lib/api/types"
import AccountsRoute from "../../src/routes/AccountsRoute"

/**
 * "Cooling down" is a live state: the server overlays it onto the stored status when it answers
 * the list. Sent as `?status=`, the API filtered its stored column before that overlay and the
 * filter matched nothing. The console now filters on the status each row actually carries.
 */

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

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

test("the status filter keeps a live cooling_down row and never sends ?status=", async () => {
  const urls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    let body: unknown = []
    if (url.includes("/usage")) body = { byAccount: [], byKey: [], byModel: [], bucket: "day" }
    else if (url.endsWith("/providers")) body = { providers: [] }
    else if (url.includes("/accounts"))
      body = [account("hot", "cooling_down"), account("fine", "active")]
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
    const chip = container.querySelector<HTMLButtonElement>(
      '[aria-label="Filter by status"] button[data-value="cooling_down"]',
    )
    if (chip === null) throw new Error("status chip missing")
    // The chip counts the live state, so "Cooling down 1" is what the press leaves.
    expect(chip.textContent).toBe("Cooling down1")
    chip.click()
    await settle()

    expect(chip.getAttribute("aria-pressed")).toBe("true")
    expect(container.querySelector('article[data-card-id="hot"]')).not.toBeNull()
    expect(container.querySelector('article[data-card-id="fine"]')).toBeNull()
    expect(urls.filter((url) => url.includes("/accounts") && url.includes("status="))).toEqual([])
  } finally {
    dispose()
    client.clear()
    container.remove()
  }
})
