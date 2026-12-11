import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { AccountView } from "../../src/lib/api/types"
import AccountsRoute from "../../src/routes/AccountsRoute"

/**
 * A failed pools read must not let Delete or Disable take a pool's only account out of service
 * without naming the pool: both confirms stay locked until membership loads, and Retry reloads it.
 */

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 25))

const ACCOUNT: AccountView = {
  id: "solo",
  label: "only-member",
  provider: "zai",
  status: "active",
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

const POOL = {
  id: "p1",
  name: "team-pool",
  policy: "priority",
  members: [{ accountId: "solo", status: "active" }],
}

const buttonNamed = (name: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === name,
  )

test("Refresh reloads the account and pool reads without starting a re-check", async () => {
  let label = ACCOUNT.label
  let poolReads = 0
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(init?.method ?? "GET")
    if (url.includes("/accounts")) return Response.json([{ ...ACCOUNT, label }])
    if (url.includes("/pools")) {
      poolReads++
      return Response.json([POOL])
    }
    if (url.includes("/providers")) return Response.json({ providers: [] })
    return Response.json({ byAccount: [], byKey: [], bucket: "day" })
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
    expect(container.textContent).toContain(ACCOUNT.label)
    const previousPoolReads = poolReads
    label = "refreshed-member"
    buttonNamed("Refresh")?.click()
    await settle()
    expect(container.textContent).toContain(label)
    expect(poolReads).toBeGreaterThan(previousPoolReads)
    expect(calls.every((method) => method === "GET")).toBe(true)
  } finally {
    dispose()
    client.clear()
    container.remove()
  }
})

for (const [action, confirmLabel] of [
  ["Delete…", "Delete account"],
  ["Disable…", "Disable account"],
] as const) {
  test(`${action} stays locked while pools failed to load, and Retry unlocks it`, async () => {
    let poolsOk = false
    let poolReads = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/pools")) {
        poolReads += 1
        return poolsOk ? Response.json([POOL]) : new Response("", { status: 500 })
      }
      if (url.includes("/usage")) return Response.json({ byAccount: [], byKey: [], bucket: "day" })
      if (url.includes("/accounts")) return Response.json([ACCOUNT])
      if (url.includes("/providers")) return Response.json({ providers: [] })
      return Response.json([])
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
      container.querySelector<HTMLButtonElement>("button[aria-haspopup=menu]")?.click()
      buttonNamed(action)?.click()
      await settle()

      expect(buttonNamed(confirmLabel)?.disabled).toBe(true)
      expect(document.body.textContent).toContain("could not be read")

      poolsOk = true
      const before = poolReads
      buttonNamed("Retry loading pools")?.click()
      await settle()

      expect(poolReads).toBeGreaterThan(before)
      expect(buttonNamed(confirmLabel)?.disabled).toBe(false)
      expect(document.body.textContent).toContain("team-pool")
    } finally {
      dispose()
      client.clear()
      container.remove()
    }
  })
}
