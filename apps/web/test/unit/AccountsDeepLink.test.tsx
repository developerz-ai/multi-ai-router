import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { AccountView, ProviderDescriptor } from "../../src/lib/api/types"
import AccountsRoute from "../../src/routes/AccountsRoute"
import { usageCoverage } from "../support/usage-coverage"

// Overview's attention rows link to the press an account needs (#555): `?reconnect=`,
// `?recheck=`, `?edit=`. The page runs it once the list has loaded, then replaces the URL so a
// refresh never presses it again; an id that is gone gets a quiet notice, never a guess.

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  window.happyDOM.setURL("about:blank")
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

// `fetchUsageSummary` parses `totals` at the wire boundary. A partial body throws
// before the overview query resolves, which stops every reactivity downstream.
function usageSummary() {
  const totals = {
    requests: 0,
    attempts: 0,
    errors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMetered: "0",
    costNotional: "0",
    unpriced: { attempts: null, since: "2026-07-18T00:00:00.000Z" },
  }
  return {
    window: "7d",
    bucket: "day",
    from: "2026-07-18T00:00:00.000Z",
    to: "2026-07-25T00:00:00.000Z",
    totals,
    coverage: usageCoverage(0),
    latency: { p50Ms: null, p95Ms: null, routerOverheadP95Ms: null, ttfbP95Ms: null },
    failures: { attempts: 0, errors: 0, partial: false, byOutcome: [] },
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
  status: AccountView["status"] = "needs_reauth",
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

interface Mount {
  readonly container: HTMLElement
  readonly urls: string[]
  /** history.pushState calls since mount — URL cleanup must replace, never push. */
  readonly pushes: () => number
  /** Lets a later providers read succeed, for the retry path. */
  readonly healProviders: () => void
}

async function mountAt(
  search: string,
  run: (mount: Mount) => void | Promise<void>,
  options: {
    readonly providersFail?: boolean
    /** Runs after mount, before any read resolves. */
    readonly beforeLoad?: (container: HTMLElement) => void
  } = {},
) {
  window.happyDOM.setURL(`http://router.test/accounts${search}`)
  const urls: string[] = []
  let providersFail = options.providersFail === true
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    urls.push(`${init?.method ?? "GET"} ${url}`)
    let body: unknown = []
    if (url.includes("/usage")) body = usageSummary()
    else if (url.includes("/recheck")) body = { rechecked: true }
    else if (url.includes("/providers")) {
      if (providersFail) return Response.json({ error: { message: "down" } }, { status: 503 })
      body = {
        providers: [descriptor("anthropic-oauth", "claude-cli"), descriptor("zai", null)],
      }
    } else if (url.includes("/accounts"))
      body = [
        account("sub", "anthropic-oauth"),
        account("key", "zai"),
        account("cool", "zai", "cooling_down"),
      ]
    return Response.json(body)
  }) as typeof fetch

  let pushes = 0
  const push = window.history.pushState.bind(window.history)
  window.history.pushState = (...args: Parameters<History["pushState"]>) => {
    pushes += 1
    push(...args)
  }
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
    options.beforeLoad?.(container)
    await settle()
    await run({
      container,
      urls,
      pushes: () => pushes,
      healProviders: () => {
        providersFail = false
      },
    })
  } finally {
    window.history.pushState = push
    dispose()
    client.clear()
    container.remove()
  }
}

const statusChip = (container: HTMLElement, value: string) => {
  const chip = container.querySelector<HTMLButtonElement>(
    `[aria-label="Filter by status"] button[data-value="${value}"]`,
  )
  if (chip === null) throw new Error(`status chip ${value} missing`)
  return chip
}

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)))

const dialogTitles = () =>
  [...document.querySelectorAll("dialog[open] h2, [role=dialog] h2")].map((h) => h.textContent)

test("?reconnect= opens the connect flow for a login, and leaves the URL clean", async () => {
  await mountAt("?reconnect=sub&tab=x", ({ pushes }) => {
    expect(dialogTitles()).toContain("Re-authorize account")
    expect(window.location.search).toBe("?tab=x")
    // Replaced, not pushed: Back leaves the page instead of landing on the action URL again.
    expect(pushes()).toBe(0)
  })
})

test("?reconnect= on an API key opens Edit, where its key is rotated", async () => {
  await mountAt("?reconnect=key", () => {
    expect(dialogTitles()).toContain("Edit label-key")
    expect(window.location.search).toBe("")
  })
})

test("?recheck= only reveals the card and focuses its Re-check; the link alone sends nothing", async () => {
  await mountAt("?recheck=cool", async ({ container, urls, pushes }) => {
    await frame()
    // An untrusted link must never fire an admin mutation by itself.
    expect(urls.some((url) => url.startsWith("POST"))).toBe(false)
    const card = container.querySelector('article[data-card-id="cool"]')
    expect(card?.getAttribute("data-linked")).toBe("true")
    const focused = document.activeElement
    expect(card?.contains(focused)).toBe(true)
    expect(focused?.textContent?.trim()).toBe("Re-check")
    expect(window.location.search).toBe("")
    expect(pushes()).toBe(0)
    ;(focused as HTMLButtonElement).click()
    await settle()
    expect(urls.filter((url) => url.startsWith("POST"))).toEqual([
      expect.stringContaining("/accounts/cool/recheck"),
    ])
  })
})

test("?recheck= on a card whose primary press is not Re-check focuses its action menu", async () => {
  await mountAt("?recheck=key", async ({ container, urls }) => {
    await frame()
    expect(urls.some((url) => url.startsWith("POST"))).toBe(false)
    const card = container.querySelector('article[data-card-id="key"]')
    expect(document.activeElement?.getAttribute("aria-haspopup")).toBe("menu")
    expect(card?.contains(document.activeElement)).toBe(true)
  })
})

test("a reconnect link waits out a failed providers read: retryable, never consumed as Edit", async () => {
  await mountAt(
    "?reconnect=sub",
    async ({ container, healProviders }) => {
      expect(dialogTitles()).toEqual([])
      expect(window.location.search).toBe("?reconnect=sub")
      expect(container.textContent).toContain("Providers could not be loaded")
      healProviders()
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Retry",
      )
      if (retry === undefined) throw new Error("no Retry")
      retry.click()
      await settle()
      expect(dialogTitles()).toContain("Re-authorize account")
      expect(window.location.search).toBe("")
    },
    { providersFail: true },
  )
})

test("?edit= opens the edit dialog for that account", async () => {
  await mountAt("?edit=sub", () => {
    expect(dialogTitles()).toContain("Edit label-sub")
  })
})

test("an unknown id says the account no longer exists and presses nothing", async () => {
  await mountAt("?edit=gone", ({ container, urls }) => {
    expect(container.textContent).toContain("That account no longer exists")
    expect(dialogTitles()).toEqual([])
    expect(urls.some((url) => url.startsWith("POST"))).toBe(false)
    expect(window.location.search).toBe("")
  })
})

test("a link that had to wait clears a filter chosen meanwhile, then reveals its card", async () => {
  await mountAt(
    "?reconnect=sub",
    async ({ container, healProviders }) => {
      statusChip(container, "disabled").click()
      await settle()
      expect(container.querySelector('article[data-card-id="sub"]')).toBeNull()

      healProviders()
      const retry = [...container.querySelectorAll("button")].find((b) => b.textContent === "Retry")
      retry?.click()
      await settle()
      expect(container.querySelector('article[data-card-id="sub"]')).not.toBeNull()
      expect(statusChip(container, "").getAttribute("aria-pressed")).toBe("true")
      expect(dialogTitles()).toContain("Re-authorize account")
    },
    { providersFail: true },
  )
})

test("before the list answers there is nothing to filter and no count to state", async () => {
  await mountAt(
    "",
    ({ container }) => {
      expect(container.textContent).toContain("3 accounts")
      expect(statusChip(container, "")).not.toBeNull()
    },
    {
      beforeLoad: (container) => {
        expect(container.textContent).not.toContain("0 accounts")
        expect(container.querySelector('[aria-label="Filter by status"]')).toBeNull()
      },
    },
  )
})

test("a reconnect link to a deleted account says it is gone, even while providers fail", async () => {
  await mountAt(
    "?reconnect=gone",
    ({ container }) => {
      expect(container.textContent).toContain("That account no longer exists")
      expect(container.textContent).not.toContain("Providers could not be loaded")
      expect(window.location.search).toBe("")
    },
    { providersFail: true },
  )
})
