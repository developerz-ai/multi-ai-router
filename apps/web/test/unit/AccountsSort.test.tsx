import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { AccountView } from "../../src/lib/api/types"
import AccountsRoute from "../../src/routes/AccountsRoute"

// The accounts page opens sorted by when capacity comes back (#557): an account that needs a
// person leads, whatever its name; the Name order is one press away.

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function account(id: string, status: AccountView["status"]): AccountView {
  return {
    id,
    label: id,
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

test("Soonest back is the default and puts the out-of-credit card first; Name re-sorts", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    let body: unknown = []
    if (url.includes("/usage")) body = { byAccount: [], byKey: [], byModel: [], bucket: "day" }
    else if (url.endsWith("/providers")) body = { providers: [] }
    else if (url.includes("/accounts"))
      body = [account("alpha", "active"), account("zulu", "exhausted")]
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
  const order = () =>
    [...container.querySelectorAll("article[data-card-id]")].map((card) =>
      card.getAttribute("data-card-id"),
    )
  try {
    await settle()
    const sortChip = (value: string) => {
      const chip = container.querySelector<HTMLButtonElement>(
        `[aria-label="Sort accounts"] button[data-value="${value}"]`,
      )
      if (chip === null) throw new Error(`sort chip ${value} missing`)
      return chip
    }
    expect(sortChip("soonest").getAttribute("aria-pressed")).toBe("true")
    expect(container.textContent).toContain("2 accounts · sorted by when capacity comes back")
    expect(order()).toEqual(["zulu", "alpha"])

    sortChip("name").click()
    await settle()
    expect(order()).toEqual(["alpha", "zulu"])
    expect(container.textContent).toContain("sorted by name")
    expect(sortChip("name").getAttribute("aria-pressed")).toBe("true")
  } finally {
    dispose()
    client.clear()
    container.remove()
  }
})
