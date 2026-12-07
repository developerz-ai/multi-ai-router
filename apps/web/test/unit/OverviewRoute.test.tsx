import { afterEach, describe, expect, test } from "bun:test"
import { createRouter } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "@solidjs/web"
import OverviewRoute from "../../src/routes/OverviewRoute"
import { usageCoverage } from "../support/usage-coverage"

/**
 * The dashboard mounted whole against a stubbed `fetch`: the fleet runway, its attention rows, the
 * capacity timeline and the summary cards, each asserted on what reaches the screen.
 */

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

const usageRequests: string[] = []

/** What `GET /accounts` answers with — each test sets its own fleet before mounting. */
let accountRows: readonly unknown[] = []

/** URL fragments this test wants answered with a 500. */
let failing: readonly string[] = []

function stubFetch(
  accounts: readonly unknown[] = [account()],
  failures: readonly string[] = [],
): void {
  usageRequests.length = 0
  accountRows = accounts
  failing = failures
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString()
    if (failing.some((fragment) => url.includes(fragment))) {
      return new Response(JSON.stringify({ error: { code: "x", message: "stub failure" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify(responseFor(url)), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
}

function responseFor(url: string): unknown {
  if (url.includes("/usage")) {
    usageRequests.push(url)
    return usageSummary()
  }
  if (url.includes("/accounts")) return accountRows
  if (url.includes("/pools")) return []
  if (url.includes("/keys")) return []
  if (url.includes("/providers")) return { providers: [] }
  if (url.includes("/settings")) return { publicUrl: null, retentionDays: 30, logLevel: "info" }
  return []
}

function mount(): { readonly dispose: () => void; readonly container: HTMLElement } {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const Router = createRouter({
    routes: [{ path: "/", component: OverviewRoute }],
    initialPath: "/",
  })
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <Router>{(props) => props.children}</Router>
      </QueryClientProvider>
    ),
    container,
  )
  return { dispose, container }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

describe("OverviewRoute", () => {
  test("spend is fixed to seven days: no window picker, one 7d usage read", async () => {
    stubFetch()
    const { dispose, container } = mount()
    try {
      await settle()

      expect(usageRequests.some((url) => url.includes("window=7d"))).toBe(true)
      expect(usageRequests.some((url) => !url.includes("window=7d"))).toBe(false)
      const labels = [...container.querySelectorAll("button")].map((button) => button.textContent)
      expect(labels).not.toContain("Today")
      expect(container.textContent).toContain("Spend · 7 days · never summed")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("the status glossary table is gone", async () => {
    stubFetch()
    const { dispose, container } = mount()
    try {
      await settle()
      expect(container.querySelector("table")).toBeNull()
      expect(container.textContent).toContain("Capacity timeline")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("an active account with a spent window is not counted routable", async () => {
    // The scenario the audit named: a Claude sub at utilization 1.0 with the reset 40 minutes out
    // stays status `active` (green dot) while candidate filtering drops it and every request 429s.
    stubFetch([account(), spentAccount({ id: "acct-2", label: "claude-max-spent" })])
    const { dispose, container } = mount()
    try {
      await settle()

      expect(container.textContent).toContain("1 of 2 routable")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("with no spent window every active account counts", async () => {
    stubFetch([account()])
    const { dispose, container } = mount()
    try {
      await settle()

      expect(container.textContent).toContain("1 of 1 routable")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a failed usage read ends the shimmer: the spend card says so rather than loading forever", async () => {
    stubFetch([account()], ["/usage"])
    const { dispose, container } = mount()
    try {
      await settle()

      const busy = [...container.querySelectorAll("[aria-busy='true']")]
      expect(busy.map((tile) => tile.textContent)).toEqual([])
      expect(container.textContent).toContain("could not load")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("no routable figure is printed before the accounts have answered", async () => {
    stubFetch([account()], ["/accounts"])
    const { dispose, container } = mount()
    try {
      await settle()

      expect(container.textContent).not.toContain("routable")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a failed Re-check all says so", async () => {
    stubFetch([account()], ["/recheck"])
    const { dispose, container } = mount()
    try {
      await settle()
      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Re-check all",
      )
      button?.click()
      await settle()

      expect(container.textContent).toContain("Re-check all failed")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a refused key gets a row: no clock fixes it and the dot only says cooling", async () => {
    stubFetch([
      {
        ...(account() as object),
        status: "cooling_down",
        label: "go-sebastian",
        availability: { ...availabilityOf(account()), cooldownReason: "credential-rejected" },
      },
    ])
    const { dispose, container } = mount()
    try {
      await settle()

      const rows = container.querySelector("ul[aria-label='Needs a person']")
      expect(rows?.textContent).toContain("go-sebastian")
      expect(rows?.textContent).toContain("refused the key")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("an exhausted account is a red row with Top up, and no countdown anywhere on its lane", async () => {
    stubFetch([{ ...(account() as object), status: "exhausted", label: "broke" }])
    const { dispose, container } = mount()
    try {
      await settle()

      const row = container.querySelector("ul[aria-label='Needs a person'] li")
      expect(row?.className).toContain("urgent")
      expect(row?.textContent).toContain("needs top-up")
      expect(row?.textContent).toContain("Top up")
      expect(container.textContent).toContain("Needs top-up · no reset is coming")
      expect(container.textContent).not.toMatch(/back in|in \d/)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a reauth account is a row with Reconnect; a healthy fleet has no rows", async () => {
    stubFetch([{ ...(account() as object), status: "needs_reauth", label: "lapsed" }])
    const first = mount()
    try {
      await settle()
      const row = first.container.querySelector("ul[aria-label='Needs a person'] li")
      expect(row?.textContent).toContain("Reconnect")
    } finally {
      first.dispose()
      first.container.remove()
    }

    stubFetch([account()])
    const second = mount()
    try {
      await settle()
      expect(second.container.querySelector("ul[aria-label='Needs a person']")).toBeNull()
    } finally {
      second.dispose()
      second.container.remove()
    }
  })
})

function availabilityOf(row: unknown): object {
  return (row as { readonly availability?: object }).availability ?? {}
}

function usageSummary(): unknown {
  const totals = {
    requests: 42,
    attempts: 45,
    errors: 3,
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMetered: "0",
    costNotional: "0",
  }
  return {
    window: "today",
    bucket: "hour",
    from: "2026-07-27T00:00:00.000Z",
    to: "2026-07-27T12:00:00.000Z",
    totals,
    coverage: usageCoverage(45),
    latency: { p50Ms: 1, p95Ms: 2, routerOverheadP95Ms: 1, ttfbP95Ms: 1 },
    failures: { attempts: 45, errors: 3, partial: false, byOutcome: [] },
    axis: [],
    series: [],
    byKey: [],
    byAccount: [],
    byPool: [],
    byModel: [],
    byOwner: [],
    byTool: [],
  }
}

function account(): unknown {
  return {
    id: "acct-1",
    label: "dev",
    provider: "anthropic",
    status: "active",
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 1,
    priority: 1,
    billing: "metered",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

/** Active — green dot — but blocked by a spent five-hour window, as the server reports it. */
function spentAccount(overrides: Record<string, unknown>): unknown {
  return {
    ...(account() as Record<string, unknown>),
    ...overrides,
    availability: {
      configuredStatus: "active",
      resetsAt: null,
      resetSource: "unknown",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      inFlight: 0,
      quotaWindows: [
        {
          window: "five_hour",
          utilization: 1,
          utilizationSource: "threshold-triggered",
          resetsAt: "2026-07-27T12:40:00.000Z",
          resetSource: "provider-reported",
          lastCheckedAt: "2026-07-27T12:00:00.000Z",
          spent: true,
          tokensUsed: null,
          tokenLimit: null,
        },
      ],
    },
  }
}
