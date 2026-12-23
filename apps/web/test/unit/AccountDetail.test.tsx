import { describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { flush } from "solid-js"
import { render } from "solid-js/web"
import type { AccountView, ProviderDescriptor, QuotaWindowView } from "../../src/lib/api/types"
import { NO_USAGE } from "../../src/lib/usage-index"
import { AccountDetail, type AccountDetailProps } from "../../src/routes/accounts/AccountDetail"
import { typeInto } from "../support/dom"
import { DomEvent } from "../support/solid-plugin"

const NOW = Date.parse("2026-07-26T00:00:00.000Z")

const PROVIDER: ProviderDescriptor = {
  id: "anthropic-api",
  transport: "http",
  authKind: "api-key",
  nativeDialect: "anthropic",
  supportedDialects: ["anthropic"],
  requiresBaseUrl: false,
  requiresConfigDir: false,
  connectFlow: null,
  creatable: true,
  reason: null,
  defaultBilling: "metered",
  billingFixed: false,
}

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    id: "acc-1",
    label: "Very Long Production Account Name That Must Wrap",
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

function windowView(overrides: Partial<QuotaWindowView> = {}): QuotaWindowView {
  return {
    window: "five_hour",
    utilization: 0.5,
    utilizationSource: "provider-reported",
    resetsAt: "2026-07-26T02:00:00.000Z",
    resetSource: "provider-reported",
    lastCheckedAt: "2026-07-25T23:59:00.000Z",
    spent: false,
    tokensUsed: null,
    tokenLimit: null,
    ...overrides,
  }
}

function mount(
  row: AccountView,
  overrides: Partial<AccountDetailProps> = {},
): { container: HTMLElement; dispose: () => void; props: AccountDetailProps } {
  const props: AccountDetailProps = {
    account: row,
    discoveringIds: new Set(),
    loginLost: false,
    nowMs: NOW,
    onClose: () => {},
    onConnect: () => {},
    onDiscoverModels: () => {},
    onRecheck: () => {},
    onTest: () => {},
    provider: PROVIDER,
    recheckingIds: new Set(),
    testingIds: new Set(),
    usage: { ...NO_USAGE, requests: 934, costMetered: 12.5, costNotional: 3.25 },
    usageLoading: false,
    ...overrides,
  }
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <AccountDetail {...props} />
      </QueryClientProvider>
    ),
    container,
  )
  return { container, dispose, props }
}

describe("account detail pane", () => {
  test("shows the status sentence, split spend and window detail", () => {
    const { container, dispose } = mount(
      account({
        availability: {
          configuredStatus: "active",
          resetsAt: null,
          resetSource: "unknown",
          lastCheckedAt: "2026-07-25T23:59:00.000Z",
          consecutiveFailures: 0,
          inFlight: 0,
          quotaWindows: [windowView()],
        },
      }),
    )
    try {
      const text = container.textContent ?? ""
      expect(container.querySelector('[role="dialog"]')).not.toBeNull()
      expect(container.querySelector("[data-status-sentence]")?.textContent).toBeTruthy()
      expect(text).toContain("Metered spend")
      expect(text).toContain("Notional spend")
      expect(text).toContain("934 / 7d")
      expect(text).toContain("$12.50")
      expect(text).toContain("$3.25")
      expect(text).toContain("Quota windows")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("states the provider balance, and unknown where the provider exposes none", () => {
    const read = mount(
      account({
        provider: "deepseek",
        balance: {
          kind: "read",
          amounts: [{ currency: "USD", available: 74.75 }],
          fetchedAt: "2026-07-25T23:55:00.000Z",
          stale: false,
        },
      }),
    )
    const unsupported = mount(account({ balance: { kind: "unsupported" } }))
    try {
      expect(read.container.querySelector("[data-balance]")?.textContent).toBe(
        "$74.75 left · 5m ago",
      )
      expect(unsupported.container.querySelector("[data-balance]")?.textContent).toBe("unknown")
    } finally {
      for (const mounted of [read, unsupported]) {
        mounted.dispose()
        mounted.container.remove()
      }
    }
  })

  test("exhausted shows no countdown anywhere in the pane", () => {
    const { container, dispose } = mount(
      account({
        status: "exhausted",
        availability: {
          configuredStatus: "exhausted",
          lastCheckedAt: "2026-07-25T23:59:00.000Z",
          resetsAt: "2026-07-26T02:00:00.000Z",
          resetSource: "provider-reported",
          consecutiveFailures: 0,
          inFlight: 0,
          quotaWindows: [windowView({ spent: true, resetsAt: "2026-07-26T02:00:00.000Z" })],
        },
      }),
    )
    try {
      expect(container.querySelector("[data-countdown]")).toBeNull()
      expect(container.textContent).not.toMatch(/\d+h\s+\d+m/)
      expect(container.textContent).toContain("Needs top-up")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("cooling shows both the countdown and the absolute local time", () => {
    const { container, dispose } = mount(
      account({
        status: "cooling_down",
        availability: {
          configuredStatus: "cooling_down",
          lastCheckedAt: "2026-07-25T23:59:00.000Z",
          resetsAt: "2026-07-26T02:00:00.000Z",
          resetSource: "provider-reported",
          consecutiveFailures: 0,
          inFlight: 0,
          quotaWindows: [windowView({ spent: true })],
        },
      }),
    )
    try {
      const countdown = container.querySelector("[data-countdown]")
      expect(countdown).not.toBeNull()
      expect(countdown?.textContent).toContain("2h")
      expect(countdown?.textContent).toContain("back at")
      expect(countdown?.textContent).toMatch(/\d{1,2}:\d{2}/)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("cooling without quota windows still shows its account reset", () => {
    const { container, dispose } = mount(
      account({
        status: "cooling_down",
        availability: {
          configuredStatus: "cooling_down",
          lastCheckedAt: null,
          resetsAt: "2026-07-26T02:00:00.000Z",
          resetSource: "provider-reported",
          consecutiveFailures: 0,
          inFlight: 0,
          quotaWindows: [],
        },
      }),
    )
    try {
      expect(container.querySelector("[data-countdown]")?.textContent).toContain("back at")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("reauth leads with reconnect for a subscription and re-check stays available", () => {
    let connected = false
    const { container, dispose } = mount(
      account({
        provider: "anthropic-oauth",
        credential: {
          expiresAt: null,
          subscriptionType: "max",
          rateLimitTier: null,
          present: false,
        },
        status: "needs_reauth",
      }),
      { loginLost: true, onConnect: () => (connected = true) },
    )
    try {
      const connect = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Reconnect",
      )
      expect(connect).toBeDefined()
      connect?.click()
      expect(connected).toBe(true)
      expect(container.textContent).toContain("Re-check now")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("Escape closes and the close control is labelled", () => {
    let closed = 0
    const { container, dispose } = mount(account(), { onClose: () => (closed += 1) })
    try {
      const close = container.querySelector<HTMLButtonElement>(
        '[aria-label="Close account details"]',
      )
      expect(close).not.toBeNull()
      const escapeKey = new DomEvent("keydown", { bubbles: true, cancelable: true })
      Object.defineProperty(escapeKey, "key", { value: "Escape" })
      document.dispatchEvent(escapeKey)
      expect(closed).toBe(1)
      close?.click()
      expect(closed).toBe(2)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("Escape in the subscription test's confirm closes the confirm, not the pane", () => {
    let closed = 0
    const { container, dispose } = mount(account({ provider: "anthropic-oauth" }), {
      onClose: () => (closed += 1),
      provider: { ...PROVIDER, id: "anthropic-oauth", transport: "agent-sdk" },
    })
    const confirm = () => document.body.querySelector('[role="dialog"] ul li')
    const testNow = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test now")
    try {
      flush()
      typeInto(container.querySelector("input") as HTMLInputElement, "claude-opus-5-6")
      flush()
      testNow()?.click()
      flush()
      expect(confirm()).not.toBeNull()
      const escapeKey = new DomEvent("keydown", { bubbles: true, cancelable: true })
      Object.defineProperty(escapeKey, "key", { value: "Escape" })
      document.dispatchEvent(escapeKey)
      flush()
      expect(confirm()).toBeNull()
      expect(closed).toBe(0)
      expect(container.querySelector("input")?.value).toBe("claude-opus-5-6")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("names the egress proxy, and says direct where the account has none", () => {
    const proxied = mount(account({ egressProxy: "proxy.example:8080" }))
    const direct = mount(account())
    const egress = (root: HTMLElement) =>
      [...root.querySelectorAll("dt")].find((dt) => dt.textContent === "Egress")?.nextElementSibling
        ?.textContent
    try {
      expect(egress(proxied.container)).toBe("via proxy.example:8080")
      expect(egress(direct.container)).toBe("direct")
    } finally {
      for (const mounted of [proxied, direct]) {
        mounted.dispose()
        mounted.container.remove()
      }
    }
  })

  test("reported trust stays quiet while estimated and unknown say so with a timestamp", () => {
    const estimated = mount(
      account({
        status: "cooling_down",
        availability: {
          configuredStatus: "cooling_down",
          lastCheckedAt: "2026-07-25T23:59:00.000Z",
          resetsAt: "2026-07-26T02:00:00.000Z",
          resetSource: "estimated",
          consecutiveFailures: 0,
          inFlight: 0,
          quotaWindows: [windowView({ spent: true, resetSource: "estimated" })],
        },
      }),
    )
    try {
      expect(estimated.container.querySelector("[data-countdown]")?.textContent ?? "").toContain(
        "estimated",
      )
    } finally {
      estimated.dispose()
      estimated.container.remove()
    }

    const unknown = mount(
      account({
        status: "cooling_down",
        availability: {
          configuredStatus: "cooling_down",
          lastCheckedAt: "2026-07-25T23:59:00.000Z",
          resetsAt: null,
          resetSource: "unknown",
          consecutiveFailures: 0,
          inFlight: 0,
          quotaWindows: [],
        },
      }),
    )
    try {
      expect(unknown.container.querySelector("[data-countdown]")).toBeNull()
      expect(unknown.container.textContent ?? "").toContain("No reset reported")
    } finally {
      unknown.dispose()
      unknown.container.remove()
    }
  })
})

describe("account detail pane for a leased vend key", () => {
  const VEND_PROVIDER: ProviderDescriptor = {
    ...PROVIDER,
    id: "generic-key",
    transport: "vend",
    nativeDialect: null,
    supportedDialects: [],
    requiresBaseUrl: true,
  }

  test("shows the profile, never the key, and none of the inference-only sections", () => {
    const { container, dispose } = mount(
      account({
        provider: "generic-key",
        baseUrl: "https://api.kubeez.com",
        dialect: null,
        vendProfile: {
          service: "kubeez",
          authHeader: "X-API-Key",
          authScheme: "raw",
          balance: { path: "/v1/balance", field: "credits" },
        },
      }),
      { provider: VEND_PROVIDER },
    )
    try {
      const vend = container.querySelector("[data-vend-detail]")?.textContent ?? ""
      expect(vend).toContain("kubeez")
      expect(vend).toContain("X-API-Key: <key>")
      expect(vend).toContain("GET /v1/balance → credits")
      expect(vend).toContain("https://api.kubeez.com")
      const headings = [...container.querySelectorAll("h3")].map((h) => h.textContent)
      expect(headings).toEqual(["Key vending"])
      expect(container.textContent).not.toContain("Test now")
      expect(container.textContent).toContain("Re-check now")
    } finally {
      dispose()
    }
  })
})
