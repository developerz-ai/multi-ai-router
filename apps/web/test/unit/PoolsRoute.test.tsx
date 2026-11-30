import { afterEach, describe, expect, test } from "bun:test"
import type { AccountStatus } from "@multi-ai-router/core"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { PoolMemberInput } from "../../src/lib/api/pools"
import type {
  AccountView,
  ApiKeyView,
  PoolMemberView,
  PoolView,
  QuotaWindowView,
} from "../../src/lib/api/types"
import PoolsRoute from "../../src/routes/PoolsRoute"

/**
 * The pools screen mounted whole against a stubbed `fetch`: cards, member chips in routing order,
 * the parked overflow tray, the chip popover, and the two destructive confirms.
 */

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  poolsServed = [POOL]
  providersServed = "ok"
  calls = []
})

const SOON = new Date(Date.now() + 2 * 3_600_000 + 9 * 60_000 + 30_000).toISOString()

function member(id: string, status: AccountStatus, priority: number): PoolMemberView {
  return { accountId: id, label: id, provider: "anthropic-oauth", status, weight: 100, priority }
}

function window(utilization: number): QuotaWindowView {
  return {
    window: "five_hour",
    utilization,
    utilizationSource: "continuous",
    resetsAt: SOON,
    resetSource: "provider-reported",
    lastCheckedAt: new Date().toISOString(),
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
  }
}

function account(
  id: string,
  status: AccountStatus,
  windows: readonly QuotaWindowView[],
  resetsAt: string | null = null,
): AccountView {
  return {
    id,
    label: id,
    provider: "anthropic-oauth",
    status,
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 100,
    priority: 0,
    billing: "subscription",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    availability: {
      configuredStatus: "active",
      resetsAt,
      resetSource: resetsAt === null ? "unknown" : "provider-reported",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      inFlight: 0,
      quotaWindows: windows,
    },
  }
}

// Five subscriptions of one provider plus a paid overflow: the normal fleet, not an edge case.
const POOL: PoolView = {
  id: "pool-1",
  name: "claude-fleet",
  policy: "priority-failover",
  overflowAccountId: "paid-api",
  members: [
    member("max-3", "exhausted", 2),
    member("max-1", "active", 0),
    member("paid-api", "active", 0),
    member("max-2", "cooling_down", 1),
    { ...member("max-4", "active", 3), weight: 250 },
    member("max-5", "needs_reauth", 4),
  ],
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
}

const ACCOUNTS: readonly AccountView[] = [
  account("max-1", "active", [window(0.57)]),
  account("max-2", "cooling_down", [], SOON),
  account("max-3", "exhausted", [{ ...window(1), spent: true }], SOON),
  account("max-4", "active", [window(0.9)]),
  account("max-5", "needs_reauth", []),
  account("paid-api", "active", []),
]

function key(name: string, poolIds: readonly string[]): ApiKeyView {
  return {
    id: name,
    name,
    prefix: "mar_live_abcd",
    owner: null,
    ownerKind: null,
    tool: null,
    purpose: null,
    scope: { kind: "pools", poolIds, accountIds: [] },
    rateLimit: null,
    expiresAt: null,
    revoked: false,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  }
}

interface Call {
  readonly method: string
  readonly url: string
  readonly body: unknown
}

/** What GET /pools answers with; a test swaps it to change the next poll. */
let poolsServed: readonly PoolView[] = [POOL]
/** `hang` never answers: the provider catalog still loading. */
let providersServed: "ok" | "hang" | "fail" = "ok"
let calls: Call[] = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function stubFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const method = init?.method ?? "GET"
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null
    calls.push({ method, url, body })
    if (method === "PATCH") return json(poolsServed[0])
    if (url.endsWith("/recheck")) return json({ accountId: url.split("/").at(-2), rechecked: true })
    if (url.endsWith("/pools")) return json(poolsServed)
    if (url.includes("/accounts")) return json(ACCOUNTS)
    if (url.includes("/providers")) {
      if (providersServed === "hang") return new Promise<Response>(() => {})
      if (providersServed === "fail") return json({ error: { message: "boom" } }, 500)
      return json({ providers: [] })
    }
    if (url.endsWith("/keys")) return json([key("ci-bot", ["pool-1"])])
    return json([])
  }) as typeof fetch
}

async function withRoute(
  run: (container: HTMLElement, client: QueryClient) => void | Promise<void>,
): Promise<void> {
  stubFetch()
  const container = document.createElement("div")
  document.body.appendChild(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <PoolsRoute />
      </QueryClientProvider>
    ),
    container,
  )
  try {
    await settle()
    await run(container, client)
  } finally {
    dispose()
    container.remove()
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

function chip(container: HTMLElement, id: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-account-id="${id}"]`)
  if (found === null) throw new Error(`no chip for ${id}`)
  return found
}

function chipButton(container: HTMLElement, id: string): HTMLButtonElement {
  const found = chip(container, id).querySelector("button")
  if (found === null) throw new Error(`no chip button for ${id}`)
  return found
}

function buttonIn(scope: Element, label: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  )
  if (found === undefined) throw new Error(`no button labelled "${label}"`)
  return found
}

function buttonLabelled(label: string): HTMLButtonElement {
  return buttonIn(document.body, label)
}

function orderedIds(container: HTMLElement): readonly (string | null)[] {
  return Array.from(
    container.querySelectorAll('ol[aria-label="Members in routing order"] > li'),
  ).map((li) => li.getAttribute("data-account-id"))
}

function menuItem(scope: HTMLElement, label: string): void {
  scope.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click()
  const item = Array.from(scope.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
    (element) => element.textContent?.trim() === label,
  )
  if (item === undefined) throw new Error(`no menu item "${label}"`)
  item.click()
}

describe("PoolsRoute — pool cards", () => {
  test("a card shows name, policy and the routable figure", () =>
    withRoute((container) => {
      const card = container.querySelector("article")
      expect(card?.querySelector("h2")?.textContent).toBe("claude-fleet")
      expect(card?.textContent).toContain("priority-failover")
      // max-1, max-4 and the overflow can serve; cooling, exhausted and reauth cannot.
      expect(card?.textContent).toContain("3 of 6 routable")
    }))

  test("chips run in routing order, and the overflow is only in the parked tray", () =>
    withRoute((container) => {
      const ordered = Array.from(
        container.querySelectorAll('ol[aria-label="Members in routing order"] > li'),
      ).map((li) => li.getAttribute("data-account-id"))
      expect(ordered).toEqual(["max-1", "max-2", "max-3", "max-4", "max-5"])

      const parked = container.querySelector('[aria-label="Parked overflow"]')
      expect(parked?.textContent).toContain("held until the others are spent")
      expect(parked?.querySelector('[data-account-id="paid-api"]')).not.toBeNull()
      expect(container.querySelectorAll('[data-account-id="paid-api"]')).toHaveLength(1)
    }))

  test("fill width is the capacity left; the edge goes amber under 15%", () =>
    withRoute((container) => {
      const roomy = chipButton(container, "max-1")
      expect(roomy.querySelector<HTMLElement>('[aria-hidden="true"][style]')?.style.width).toBe(
        "43%",
      )
      expect(roomy.dataset.low).toBeUndefined()
      expect(chipButton(container, "max-4").dataset.low).toBe("true")
    }))

  test("cooling, reauth and exhausted chips say so; exhausted shows no time", () =>
    withRoute((container) => {
      expect(chipButton(container, "max-2").dataset.state).toBe("cooling")
      expect(chipButton(container, "max-2").textContent).toContain("back 2h 9m")
      expect(chipButton(container, "max-5").textContent).toContain("reconnect")
      const exhausted = chipButton(container, "max-3")
      expect(exhausted.dataset.state).toBe("exhausted")
      expect(exhausted.textContent).toContain("needs top-up")
      // No countdown and no clock time: the digits on it are its name and its `p2` marker.
      expect(exhausted.textContent).not.toMatch(/\d+[dhms]\b|\d:\d\d/)
    }))

  test("the popover opens on focus, shows a cooling countdown with local time, closes on Esc", () =>
    withRoute((container) => {
      const button = chipButton(container, "max-2")
      button.focus()
      const popover = chip(container, "max-2").querySelector("section")
      expect(popover?.textContent).toContain("Back in 2h 9m")
      // Countdown and the absolute instant, side by side.
      expect(popover?.textContent).toMatch(/2h 9m · .*\d/)
      expect(popover?.textContent).toContain("Re-check")

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
      expect(chip(container, "max-2").querySelector("section")).toBeNull()
      expect(document.activeElement === button).toBe(true)
    }))

  test("an exhausted chip's popover shows needs top-up and no countdown", () =>
    withRoute((container) => {
      chipButton(container, "max-3").focus()
      const text = chip(container, "max-3").querySelector("section")?.textContent ?? ""
      expect(text).toContain("Needs top-up")
      expect(text).not.toMatch(/\bin \d/)
    }))

  test("Remove from pool… names the pool's resulting routable count", () =>
    withRoute(async (container) => {
      menuItem(chip(container, "max-1"), "Remove from pool…")
      await settle()
      expect(document.body.textContent).toContain(
        '"claude-fleet" goes from 3 of 6 routable to 2 of 5 routable.',
      )

      buttonLabelled("Remove from pool").click()
      await settle()
      const patch = calls.find((call) => call.method === "PATCH")
      if (patch === undefined) throw new Error("confirm sent no PATCH")
      expect(patch.url).toEndWith("/api/admin/pools/pool-1")
      const sent = (patch.body as { members: PoolMemberInput[] }).members
      expect(sent.map((entry) => entry.accountId)).not.toContain("max-1")
      expect(sent).toHaveLength(5)
      // The survivor's own tuning goes back unchanged: `members` replaces the whole set.
      expect(sent).toContainEqual({ accountId: "max-4", weight: 250, priority: 3 })
      expect(patch.body).not.toHaveProperty("overflowAccountId")
    }))

  test("Delete… names the live keys scoped to the pool", () =>
    withRoute(async (container) => {
      const header = container.querySelector<HTMLElement>("article header")
      if (header === null) throw new Error("no card header")
      menuItem(header, "Delete…")
      await settle()
      expect(document.body.textContent).toContain('1 key(s) name this pool: "ci-bot"')
    }))

  test("a refetch applies the new order but keeps the card, the chip and its open menu", () =>
    withRoute(async (container, client) => {
      const card = container.querySelector("article")
      const before = chip(container, "max-1")
      before.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click()

      // The next poll moves max-1 from first to last try.
      poolsServed = [
        {
          ...POOL,
          members: POOL.members.map((entry) =>
            entry.accountId === "max-1" ? { ...entry, priority: 9 } : entry,
          ),
        },
      ]
      await client.invalidateQueries({ queryKey: ["pools"] })
      await settle()

      expect(orderedIds(container)).toEqual(["max-2", "max-3", "max-4", "max-5", "max-1"])
      expect(container.querySelector("article") === card).toBe(true)
      const after = chip(container, "max-1")
      expect(after === before).toBe(true)
      expect(after.textContent).toContain("p9")
      expect(after.querySelector('[role="menu"]')).not.toBeNull()
    }))

  test("pointer: hovering an unfocused chip opens the popover and its Re-check works", () =>
    withRoute(async (container) => {
      // happy-dom does no hit testing, so the CSS gap between chip and panel cannot be crossed
      // here; this asserts the pointer path itself (enter, act inside, leave) without focus.
      const anchor = chip(container, "max-1").firstElementChild
      if (!(anchor instanceof HTMLElement)) throw new Error("no chip anchor")
      expect(anchor.querySelector("section")).toBeNull()
      anchor.dispatchEvent(new MouseEvent("mouseenter"))
      const popover = anchor.querySelector("section")
      expect(popover).not.toBeNull()

      const recheck = Array.from(popover?.querySelectorAll("button") ?? []).find(
        (button) => button.textContent?.trim() === "Re-check",
      )
      recheck?.click()
      await settle()
      expect(
        calls.some((call) => call.method === "POST" && call.url.endsWith("max-1/recheck")),
      ).toBe(true)

      anchor.dispatchEvent(new MouseEvent("mouseleave"))
      expect(anchor.querySelector("section")).toBeNull()
    }))

  test("Reconnect waits for the provider catalog instead of opening key editing", async () => {
    providersServed = "hang"
    await withRoute(async (container) => {
      chipButton(container, "max-5").focus()
      buttonIn(chip(container, "max-5"), "Reconnect").click()
      await settle()
      expect(document.body.textContent).toContain("Loading this provider's sign-in")
      expect(document.body.textContent).not.toContain("Edit max-5")
    })
  })

  test("Reconnect says the catalog failed and offers a retry, never key editing", async () => {
    providersServed = "fail"
    await withRoute(async (container) => {
      chipButton(container, "max-5").focus()
      buttonIn(chip(container, "max-5"), "Reconnect").click()
      await settle()
      expect(document.body.textContent).toContain("The provider list could not be loaded")
      expect(buttonIn(document.body, "Try again")).toBeDefined()
      expect(document.body.textContent).not.toContain("Edit max-5")
    })
  })
})
