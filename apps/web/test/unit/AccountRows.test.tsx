import { describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { AccountView, ProviderDescriptor, QuotaWindowView } from "../../src/lib/api/types"
import { formatAbsolute } from "../../src/lib/format"
import { NO_USAGE, type UsageRowSummary } from "../../src/lib/usage-index"
import { AccountRows, type AccountRowsProps } from "../../src/routes/accounts/AccountRows"

// The Accounts List view (#665): one row per account, built from the card's own helpers.

const NOW = Date.parse("2026-07-26T00:00:00.000Z")
const MINUTE = 60_000

const descriptor = (connectFlow: ProviderDescriptor["connectFlow"]): ProviderDescriptor => ({
  id: connectFlow === null ? "anthropic-api" : "anthropic-oauth",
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
const API = descriptor(null)

function account(overrides: Partial<AccountView>): AccountView {
  return {
    id: "acc-1",
    label: "prod-claude-1",
    provider: "anthropic-api",
    status: "active",
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: "anthropic",
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 1,
    priority: 0,
    billing: "metered",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

function window(overrides: Partial<QuotaWindowView>): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.4,
    utilizationSource: "provider-reported",
    resetsAt: new Date(NOW + 2 * 60 * MINUTE).toISOString(),
    resetSource: "provider-reported",
    lastCheckedAt: "2026-07-25T23:59:00.000Z",
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

const availability = (
  status: AccountView["status"],
  over: Partial<NonNullable<AccountView["availability"]>> = {},
): NonNullable<AccountView["availability"]> => ({
  configuredStatus: status,
  resetsAt: null,
  resetSource: "unknown",
  lastCheckedAt: new Date(NOW - 2 * MINUTE).toISOString(),
  consecutiveFailures: 0,
  inFlight: 0,
  ...over,
})

const DEFAULTS: Omit<AccountRowsProps, "accounts"> = {
  label: "Anthropic accounts",
  nowMs: NOW,
  discoveringIds: new Set(),
  onConnect: () => {},
  onDelete: () => {},
  onDisable: () => {},
  onDiscoverModels: () => {},
  onEdit: () => {},
  onEnable: () => {},
  onOpenDetail: () => {},
  onRecheck: () => {},
  onTest: () => {},
  providerFor: () => API,
  recheckingIds: new Set(),
  selectedId: null,
  testingIds: new Set(),
  usage: new Map(),
  usageBucket: "day",
  usageLoading: false,
  usageTruncated: false,
}

function withMount(
  accounts: readonly AccountView[],
  overrides: Partial<AccountRowsProps>,
  run: (container: HTMLElement) => void,
): void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <AccountRows accounts={accounts} {...DEFAULTS} {...overrides} />
      </QueryClientProvider>
    ),
    container,
  )
  try {
    run(container)
  } finally {
    dispose()
    container.remove()
  }
}

const rowOf = (root: ParentNode, id = "acc-1") => {
  const row = root.querySelector<HTMLElement>(`[data-geometry="account-row"][data-card-id="${id}"]`)
  if (row === null) throw new Error(`no row ${id}`)
  return row
}
const primaryOf = (row: HTMLElement) =>
  row.querySelector<HTMLButtonElement>("[data-row-actions] button:not([aria-haspopup])")

describe("one row per status", () => {
  test("cooling_down: a countdown plus the absolute time it comes back", () => {
    const back = new Date(NOW + 47 * MINUTE).toISOString()
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("cooling_down", {
            resetsAt: back,
            resetSource: "provider-reported",
          }),
        }),
      ],
      {},
      (container) => {
        const headline = rowOf(container).querySelector<HTMLElement>("[data-row-headline]")
        expect(headline?.dataset.kind).toBe("cooling")
        expect(headline?.textContent).toContain("back in 47m")
        // The absolute instant is printed, not only hovered, and the hover says it too.
        const at = formatAbsolute(NOW + 47 * MINUTE)
        expect(headline?.textContent).toContain(`back at ${at}`)
        expect(headline?.getAttribute("title")).toContain(at)
        expect(primaryOf(rowOf(container))?.textContent?.trim()).toBe("Re-check")
      },
    )
  })

  test("exhausted: Needs top-up and never a countdown", () => {
    withMount(
      [
        account({
          status: "exhausted",
          availability: availability("exhausted", {
            resetsAt: new Date(NOW + 47 * MINUTE).toISOString(),
            resetSource: "provider-reported",
            quotaWindows: [window({ spent: true, utilization: 1 })],
          }),
        }),
      ],
      {},
      (container) => {
        const row = rowOf(container)
        const headline = row.querySelector("[data-row-headline]")
        expect(headline?.textContent).toContain("Needs top-up")
        expect(headline?.textContent ?? "").not.toMatch(/\d/)
        expect(row.textContent ?? "").not.toMatch(/back in|left\b|\bin \d/)
        expect(primaryOf(row)?.textContent?.trim()).toBe("Top up")
      },
    )
  })

  test("needs_reauth on a provider with a sign-in: Reconnect, and the windows are unknown", () => {
    withMount(
      [
        account({
          provider: "anthropic-oauth",
          billing: "subscription",
          status: "needs_reauth",
          availability: availability("needs_reauth", { quotaWindows: [window({})] }),
        }),
      ],
      { providerFor: () => descriptor("claude-cli") },
      (container) => {
        const row = rowOf(container)
        expect(row.querySelector("[data-row-headline]")?.textContent).toContain("Login expired")
        expect(primaryOf(row)?.textContent?.trim()).toBe("Reconnect")
        expect(row.querySelector("[data-row-windows]")?.textContent).toContain("windows unknown")
      },
    )
  })

  test("active with windows: two bars with their percent, usage and last checked", () => {
    const usage = new Map([["acc-1", { ...NO_USAGE, requests: 1200, costMetered: 3.5 }]])
    withMount(
      [
        account({
          availability: availability("active", {
            quotaWindows: [
              window({ window: "five_hour", utilization: 0.34 }),
              window({ window: "seven_day", utilization: 0.58 }),
            ],
          }),
        }),
      ],
      { usage },
      (container) => {
        const row = rowOf(container)
        const bars = [...row.querySelectorAll("[data-row-window]")].map((bar) => bar.textContent)
        expect(bars).toEqual(["5h34%", "7d58%"])
        expect(row.textContent).toContain("1.2k req / 7d")
        expect(row.textContent).toContain("$3.50")
        expect(row.textContent).not.toContain("notional")
        expect(row.querySelector("[data-row-checked]")?.textContent).toBe("2m ago")
        expect(primaryOf(row)?.textContent?.trim()).toBe("Test now")
      },
    )
  })

  test("missing from a truncated breakdown is a dash, not 'no traffic'", () => {
    withMount([account({})], { usageTruncated: true }, (container) => {
      const cost = rowOf(container).querySelector('[data-geometry="account-cost"]')
      expect(cost?.textContent).toBe("—")
    })
  })

  test("a metered account with no windows says metered", () => {
    withMount([account({})], {}, (container) => {
      expect(rowOf(container).querySelector("[data-row-windows]")?.textContent).toBe("metered")
    })
  })
})

test("the name is truncated on screen and whole in the tooltip and the accessible name", () => {
  const long = "a-very-long-account-name-that-does-not-fit-the-column-anywhere"
  withMount([account({ label: long })], {}, (container) => {
    const row = rowOf(container)
    const name = row.querySelector<HTMLElement>("h3")
    expect(name?.getAttribute("title")).toBe(long)
    expect(name?.textContent).toBe(long)
    expect(row.getAttribute("aria-labelledby")).toBe(name?.id ?? "missing")
  })
})

test("clicking a row opens its detail with the row as the focus target; its buttons do not", () => {
  const opened: [string, HTMLElement | null | undefined][] = []
  withMount(
    [account({ id: "acc-1" }), account({ id: "acc-2", label: "second" })],
    { onOpenDetail: (row, opener) => opened.push([row.id, opener]) },
    (container) => {
      const row = rowOf(container, "acc-2")
      expect(row.tabIndex).toBe(0)
      row.querySelector<HTMLElement>("[data-row-headline]")?.click()
      expect(opened).toHaveLength(1)
      expect(opened[0]?.[0]).toBe("acc-2")
      expect(opened[0]?.[1] === row).toBe(true)
      row.querySelector<HTMLButtonElement>("button[aria-haspopup]")?.click()
      expect(opened).toHaveLength(1)
    },
  )
})

test("Test now from a row opens the detail pane, where the test lives", () => {
  const opened: string[] = []
  withMount([account({})], { onOpenDetail: (row) => opened.push(row.id) }, (container) => {
    primaryOf(rowOf(container))?.click()
    expect(opened).toEqual(["acc-1"])
  })
})

test("a poll recreates no row: the selection, an open menu and its focus survive", () => {
  const [usage, setUsage] = createSignal<ReadonlyMap<string, UsageRowSummary>>(new Map())
  const [accounts, setAccounts] = createSignal<readonly AccountView[]>([
    account({ id: "acc-1" }),
    account({ id: "acc-2" }),
  ])
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <AccountRows {...DEFAULTS} accounts={accounts()} selectedId="acc-2" usage={usage()} />
      </QueryClientProvider>
    ),
    container,
  )
  try {
    const row = rowOf(container, "acc-2")
    expect(row.closest("li")?.dataset.selected).toBe("true")
    expect(row.getAttribute("aria-current")).toBe("true")
    expect(rowOf(container, "acc-1").closest("li")?.dataset.selected).toBeUndefined()
    row.querySelector<HTMLButtonElement>("button[aria-haspopup]")?.click()
    const focused = document.activeElement
    expect(focused?.getAttribute("role")).toBe("menuitem")

    setUsage(new Map([["acc-2", { ...NO_USAGE, requests: 4321 }]]))
    setAccounts([account({ id: "acc-1" }), account({ id: "acc-2", label: "renamed" })])

    expect(rowOf(container, "acc-2") === row).toBe(true)
    expect(document.activeElement === focused).toBe(true)
    expect(row.querySelector("[role=menu]")).not.toBeNull()
    expect(row.querySelector("h3")?.textContent).toBe("renamed")
    expect(row.textContent).toContain("4.3k req")
    expect(row.closest("li")?.dataset.selected).toBe("true")
  } finally {
    dispose()
    container.remove()
  }
})
