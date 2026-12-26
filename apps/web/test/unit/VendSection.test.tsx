import { afterEach, describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { LeaseView, VendStatusView } from "../../src/lib/api/vend"
import { VendSection } from "../../src/routes/pools/VendSection"

/** The Key vending section of a pool card, mounted against a stubbed admin API. */

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const NOW = Date.parse("2026-12-06T12:00:00.000Z")

const STATUS: VendStatusView = {
  pool: "kubeez",
  ready: 1,
  accounts: [
    { accountId: "k1", label: "kubeez-1", state: "ready", activeLeases: 2, balance: 1250 },
    {
      accountId: "k2",
      label: "kubeez-2",
      state: "cooling_down",
      resetAt: "2026-12-06T12:05:00.000Z",
      activeLeases: 0,
    },
    { accountId: "k3", label: "kubeez-3", state: "exhausted", activeLeases: 0, balance: 0 },
  ],
}

const LEASES: readonly LeaseView[] = [
  {
    id: "lease-1",
    accountId: "k3",
    accountLabel: "kubeez-3",
    routerKeyName: "video-app",
    issuedAt: "2026-12-06T11:00:00.000Z",
    expiresAt: "2026-12-06T11:15:00.000Z",
    releasedAt: "2026-12-06T11:05:00.000Z",
    reportedState: "exhausted",
    reportedAt: "2026-12-06T11:05:00.000Z",
    detail: "402 from upstream",
    active: false,
  },
]

async function mount(
  run: (container: HTMLElement, urls: readonly string[]) => void,
  options: { readonly statusFails?: boolean } = {},
) {
  const urls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString()
    urls.push(url)
    if (options.statusFails === true && url.includes("/vend-status")) {
      return Response.json({ error: { message: "the router is down" } }, { status: 502 })
    }
    const body = url.includes("/vend-status") ? STATUS : LEASES
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
  }) as typeof fetch
  const container = document.createElement("div")
  document.body.appendChild(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <VendSection nowMs={NOW} poolId="pool-1" />
      </QueryClientProvider>
    ),
    container,
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    run(container, urls)
  } finally {
    dispose()
    container.remove()
  }
}

const rowText = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-vend-account="${id}"]`)?.textContent ?? ""

describe("VendSection", () => {
  test("reads the pool's vend status and its recent leases", async () => {
    await mount((container, urls) => {
      expect(urls.some((url) => url.endsWith("/pools/pool-1/vend-status"))).toBe(true)
      expect(urls.some((url) => url.includes("/pools/pool-1/leases?limit=20"))).toBe(true)
      expect(container.textContent).toContain("1 of 3 ready")
    })
  })

  test("a status that fails to load is its own error card: the leases stay", async () => {
    await mount(
      (container) => {
        expect(container.textContent).toContain("Key vending status could not be loaded")
        expect(container.textContent).toContain("video-app")
      },
      { statusFails: true },
    )
  })

  test("a cooling key shows a countdown; an exhausted one says needs top-up and never counts", async () => {
    await mount((container) => {
      expect(rowText(container, "k2")).toContain("in 5m")
      expect(rowText(container, "k3")).toContain("Needs top-up")
      expect(rowText(container, "k3")).not.toMatch(/\bin \d/)
      expect(rowText(container, "k1")).toContain("2 active leases")
    })
  })

  test("the lease table names the key and the app's report", async () => {
    await mount((container) => {
      const table = container.querySelector("table")?.textContent ?? ""
      expect(table).toContain("video-app")
      expect(table).toContain("exhausted")
    })
  })
})
