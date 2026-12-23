import { describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { createSignal, flush } from "solid-js"
import { render } from "solid-js/web"
import type { AccountView, ProviderDescriptor, QuotaWindowView } from "../../src/lib/api/types"
import { NO_USAGE, type UsageRowSummary } from "../../src/lib/usage-index"
import { AccountCards, type AccountCardsProps } from "../../src/routes/accounts/AccountCards"
import { typeInto } from "../support/dom"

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
    resetsAt: "2026-07-26T02:00:00.000Z",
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
  lastCheckedAt: null,
  consecutiveFailures: 0,
  inFlight: 0,
  ...over,
})

const DEFAULTS: Omit<AccountCardsProps, "accounts"> = {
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
  providerFor: () => PROVIDER,
  recheckingIds: new Set(),
  selectedId: null,
  testingIds: new Set(),
  usage: new Map(),
  usageBucket: "day",
  usageLoading: false,
  usageTruncated: false,
}

/** Footer re-checks read a TanStack hook, so the cards need a real client, as in the app. */
function withMount(
  accounts: readonly AccountView[],
  overrides: Partial<AccountCardsProps>,
  run: (container: HTMLElement) => void | Promise<void>,
): void | Promise<void> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <AccountCards accounts={accounts} {...DEFAULTS} {...overrides} />
      </QueryClientProvider>
    ),
    container,
  )
  const finish = () => {
    dispose()
    container.remove()
  }
  // A menu opens on a microtask in Solid 2, so a case that opens one hands back a promise; the
  // mount must outlive that microtask, not tear down under it.
  try {
    const result = run(container)
    if (result instanceof Promise) return result.finally(finish)
  } catch (error) {
    finish()
    throw error
  }
  finish()
}

test("mount cleanup runs when an assertion throws synchronously", () => {
  let mounted: HTMLElement | undefined
  expect(() =>
    withMount([account({})], {}, (container) => {
      mounted = container
      throw new Error("fixture failure")
    }),
  ).toThrow("fixture failure")
  expect(mounted?.isConnected).toBe(false)
})

test("each card offers a detail control that reports its own account", () => {
  let opened: string | null = null
  withMount(
    [account({ id: "acc-1", label: "Prod One" }), account({ id: "acc-2", label: "Prod Two" })],
    { onOpenDetail: (row) => (opened = row.id) },
    (container) => {
      const buttons = [...container.querySelectorAll<HTMLButtonElement>("[data-detail-open]")]
      expect(buttons.map((button) => button.dataset.detailOpen)).toEqual(["acc-1", "acc-2"])
      // J/K row navigation needs a focusable card (see useAccountDetail).
      const cards = [...container.querySelectorAll<HTMLElement>("article[data-card-id]")]
      expect(cards.map((card) => card.tabIndex)).toEqual([0, 0])
      buttons[1]?.click()
      expect(opened).toBe("acc-2")
    },
  )
})

const buttonNamed = (root: ParentNode, name: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === name,
  )
  if (found === undefined) throw new Error(`no button "${name}"`)
  return found
}

const openMenu = async (card: Element) => {
  // Settle first, then click, then settle. Solid 2 applies the `open` write on a microtask, so the
  // trigger's handler would otherwise read the previous click's value: after a selection closed
  // the menu it still reads `true` and the click closes instead of opening.
  await nextFrame()
  card.querySelector<HTMLButtonElement>("button[aria-haspopup=menu]")?.click()
  await nextFrame()
}

/** Lets one microtask run, then applies what it wrote. The in-tick read of a Solid 2 write. */
const nextFrame = async () => {
  await Promise.resolve()
  flush()
}

describe("AccountCards", () => {
  test("an exhausted card shows no countdown anywhere", () => {
    withMount(
      [
        account({
          provider: "anthropic-oauth",
          billing: "subscription",
          status: "exhausted",
          credential: {
            expiresAt: "2026-08-20T00:00:00.000Z",
            subscriptionType: "max",
            rateLimitTier: "default_claude_max_20x",
            present: true,
            accessTokenExpiresAt: null,
            lastLoginAt: null,
            renewsAt: "2026-08-20T00:00:00.000Z",
            renewsAtSource: "reported",
            daysUntilRenewal: 25,
            renewalRequiredSoon: false,
            renewalWarnDays: 7,
          },
          availability: availability("exhausted", {
            resetsAt: "2026-07-27T00:00:00.000Z",
            resetSource: "provider-reported",
            quotaWindows: [
              window({ spent: true, utilization: 1 }),
              window({ window: "seven_day", resetsAt: "2026-07-30T00:00:00.000Z" }),
            ],
          }),
        }),
      ],
      {},
      (container) => {
        const text = container.textContent ?? ""
        expect(text).toContain("Needs top-up")
        expect(text).toContain("Top up at the provider, then this re-check brings it back.")
        expect(container.querySelector("[data-countdown]")).toBeNull()
        expect(container.querySelectorAll("[class*='absolute']").length).toBe(0)
        // No "in 2h", no "2h 9m", no "back at": nothing that reads as "wait and it comes back".
        expect(text).not.toMatch(/\bin \d/)
        expect(text).not.toMatch(/\d+[dhm] \d+[hms]\b/)
        expect(text).not.toContain("back at")
        expect(text).toContain("login until")
      },
    )
  })

  test("a cooling card shows the countdown and the local time it comes back", () => {
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("cooling_down", {
            resetsAt: "2026-07-26T02:09:00.000Z",
            resetSource: "provider-reported",
          }),
        }),
      ],
      {},
      (container) => {
        expect(container.querySelector("[data-countdown]")?.textContent).toContain("2h 9m")
        expect(container.textContent).toContain("back at")
        expect(container.textContent).not.toContain("Needs top-up")
      },
    )
  })

  test("an estimated return is marked ~ on the big figure, not with a pill", () => {
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("cooling_down", {
            resetsAt: "2026-07-26T02:09:00.000Z",
            resetSource: "estimated",
          }),
        }),
      ],
      {},
      (container) => {
        const figure = container.querySelector("[data-countdown]")
        expect(figure?.textContent?.startsWith("~2h 9m")).toBe(true)
        expect(figure?.querySelector("[title]")?.getAttribute("title")?.toLowerCase()).toContain(
          "estimated",
        )
        // No badge reading "estimated" in the hero (the window rows may still say it).
        const hero = figure?.parentElement
        const badges = [...(hero?.querySelectorAll("*") ?? [])].filter(
          (el) => el.textContent?.trim().toLowerCase() === "estimated" && el.children.length === 0,
        )
        expect(badges).toHaveLength(0)
      },
    )
  })

  test("an estimated hero: the ~ is sight only, and the spoken figure says (estimated)", () => {
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("cooling_down", {
            resetsAt: "2026-07-26T02:09:00.000Z",
            resetSource: "estimated",
          }),
        }),
      ],
      {},
      (container) => {
        const figure = container.querySelector<HTMLElement>("[data-countdown]")
        const tilde = [...(figure?.querySelectorAll("span") ?? [])].find(
          (span) => span.textContent?.trim() === "~",
        )
        expect(tilde?.getAttribute("aria-hidden")).toBe("true")
        // What a screen reader reads: the figure with every aria-hidden part taken out.
        const spoken = figure?.cloneNode(true) as HTMLElement
        for (const hidden of spoken.querySelectorAll("[aria-hidden='true']")) hidden.remove()
        expect(spoken.textContent).not.toContain("~")
        expect(spoken.textContent).toContain("2h 9m")
        expect(spoken.textContent).toContain("(estimated)")
      },
    )
  })

  test("window rows: reported is unmarked, estimated prefixed ~, unknown in words, spent tagged", () => {
    withMount(
      [
        account({
          provider: "anthropic-oauth",
          availability: availability("active", {
            quotaWindows: [
              window({}),
              window({ window: "seven_day", resetSource: "estimated" }),
              window({ window: "seven_day_opus", resetSource: "unknown", resetsAt: null }),
              window({ window: "seven_day_sonnet", spent: true, utilization: 1 }),
            ],
          }),
        }),
      ],
      {},
      (container) => {
        const rows = [...container.querySelectorAll("li[data-spent]")]
        const tags = rows.map((row) =>
          [...row.querySelectorAll("[class*='badge']")].map((badge) => badge.textContent),
        )
        expect(tags).toEqual([[], [], [], ["spent"]])
        expect(rows[0]?.textContent).not.toContain("~")
        expect(rows[1]?.textContent).toMatch(/~\d/)
        expect(rows[2]?.textContent).toContain("reset unknown")
        // Spent sits beside the reset, never in its place: the time and the countdown stay.
        expect(rows[3]?.textContent).toContain("spent")
        expect(rows[3]?.textContent).toContain("in 2h")
        expect(rows[3]?.querySelector("[data-reset-at]")).not.toBeNull()
      },
    )
  })

  test("a spent window with an estimated reset keeps its ~ and says estimated on hover", () => {
    withMount(
      [
        account({
          provider: "anthropic-oauth",
          availability: availability("active", {
            quotaWindows: [window({ spent: true, utilization: 1, resetSource: "estimated" })],
          }),
        }),
      ],
      {},
      (container) => {
        const row = container.querySelector("li[data-spent='true']")
        expect(row?.textContent).toContain("spent")
        expect(row?.textContent).toMatch(/~\d/)
        expect(row?.querySelector("[role=img]")?.getAttribute("title")).toContain("(estimated)")
      },
    )
  })

  test("every bar sits on one axis: the same reset lands at the same x on two cards", () => {
    const sameReset = (id: string, kind: QuotaWindowView["window"]) =>
      account({
        id,
        label: id,
        provider: "anthropic-oauth",
        availability: availability("active", {
          quotaWindows: [window({ window: kind, resetsAt: "2026-07-27T06:00:00.000Z" })],
        }),
      })
    withMount([sameReset("a", "seven_day"), sameReset("b", "seven_day_opus")], {}, (container) => {
      const ticks = [...container.querySelectorAll<HTMLElement>("[data-reset-tick]")]
      expect(ticks.length).toBe(2)
      expect(ticks[0]?.style.left).toBe(ticks[1]?.style.left)
      expect(container.querySelector("[class*='ticks']")?.textContent).toBe("now+12h+4d+7d")
    })
  })

  test("an exhausted card draws no reset tick and prints no reset time", () => {
    withMount(
      [
        account({
          status: "exhausted",
          availability: availability("exhausted", {
            quotaWindows: [window({ spent: true, utilization: 1 })],
          }),
        }),
      ],
      {},
      (container) => {
        expect(container.querySelector("[data-reset-tick]")).toBeNull()
        expect(container.querySelector("article")?.getAttribute("data-hero")).toBe("topup")
      },
    )
  })

  test("a metered account with no windows says so in one flat row instead of bars", () => {
    withMount([account({})], {}, (container) => {
      expect(container.textContent).toContain("metered · no quota windows")
      expect(container.querySelector("li[data-spent]")).toBeNull()
    })
  })

  test("a lost login shows no stale windows, only that they are unknown until reconnect", () => {
    withMount(
      [
        account({
          status: "needs_reauth",
          provider: "anthropic-oauth",
          billing: "subscription",
          availability: availability("needs_reauth", { quotaWindows: [window({})] }),
        }),
      ],
      {},
      (container) => {
        expect(container.textContent).toContain("windows unknown until reconnected")
        expect(container.querySelector("li[data-spent]")).toBeNull()
      },
    )
  })

  test("one card per account, named by its label, each in its own list item", () => {
    withMount(
      [
        account({ id: "a", label: "acc-a" }),
        account({ id: "b", label: "acc-b", status: "disabled" }),
      ],
      {},
      (container) => {
        const cards = [...container.querySelectorAll("article[data-card-id]")]
        expect(cards.map((card) => card.getAttribute("data-card-id"))).toEqual(["a", "b"])
        expect(cards[1]?.querySelector("h3")?.textContent).toBe("acc-b")
      },
    )
  })

  test("a long name wraps between words, never inside one", () => {
    const label = "platform-relay-eu-west-primary-long-haul-account"
    withMount([account({ label })], {}, (container) => {
      const name = container.querySelector("h3")
      expect(name?.textContent).toBe(label)
      // Clamped to two lines in CSS; the full name is always on hover.
      expect(name?.getAttribute("title")).toBe(label)
      expect(name?.querySelectorAll("wbr").length).toBe(label.split("-").length)
    })
  })

  test("Edit lives in the overflow menu and hands back the account it belongs to", async () => {
    let edited: AccountView | undefined
    await withMount(
      [account({ id: "a", label: "acc-a" }), account({ id: "b", label: "acc-b" })],
      { onEdit: (target) => (edited = target) },
      async (container) => {
        const second = container.querySelector('article[data-card-id="b"]')
        if (second === null) throw new Error("card b missing")
        await openMenu(second)
        buttonNamed(second, "Edit").click()
        expect(edited?.id).toBe("b")
      },
    )
  })

  test("Disable and Delete are in the menu, marked destructive", async () => {
    const pressed: string[] = []
    await withMount(
      [account({})],
      {
        onDisable: () => pressed.push("disable"),
        onDelete: () => pressed.push("delete"),
      },
      async (container) => {
        const card = container.querySelector("article") as Element
        await openMenu(card)
        expect(buttonNamed(card, "Disable…").dataset.tone).toBe("danger")
        buttonNamed(card, "Disable…").click()
        await openMenu(card)
        buttonNamed(card, "Delete…").click()
        expect(pressed).toEqual(["disable", "delete"])
      },
    )
  })

  test("a never-used account reads the word never; a stamped one its relative last use", () => {
    withMount([account({ lastUsedAt: null })], {}, (container) => {
      expect(container.textContent).toContain("used never")
      expect(container.textContent).not.toContain("Invalid Date")
    })
    withMount([account({ lastUsedAt: "2026-07-25T23:00:00.000Z" })], {}, (container) => {
      expect(container.textContent).toContain("used 1h ago")
    })
  })

  test("an active account with a spent window says so at headline level, and only then", () => {
    withMount(
      [
        account({
          availability: availability("active", {
            quotaWindows: [
              window({ spent: true, utilization: 1, resetsAt: "2026-07-26T00:40:00Z" }),
            ],
          }),
        }),
      ],
      {},
      (container) => {
        expect(container.textContent).toContain("window spent — not routable")
        expect(buttonNamed(container, "Re-check")).toBeDefined()
      },
    )
    withMount([account({})], {}, (container) => {
      expect(container.textContent).not.toContain("window spent")
    })
  })

  test("a malformed reset instant never renders as Invalid Date or a zero countdown", () => {
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("cooling_down", {
            resetsAt: "not-an-instant",
            resetSource: "provider-reported",
          }),
        }),
      ],
      {},
      (container) => {
        expect(container.textContent).not.toContain("Invalid Date")
        expect(container.textContent).not.toContain("in 0s")
      },
    )
  })

  test("an unknown-source reset prints no instant beside its own admission", () => {
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("cooling_down", { resetsAt: "2026-07-26T01:00:00.000Z" }),
        }),
      ],
      {},
      (container) => {
        expect(container.textContent).toContain("Unknown")
        expect(container.textContent).not.toContain("back at")
        expect(container.querySelectorAll("[class*='absolute']").length).toBe(0)
      },
    )
  })

  test("a refused key says where to rotate it, and leads with that press", () => {
    let edited = false
    withMount(
      [
        account({
          status: "cooling_down",
          availability: availability("active", {
            resetSource: "estimated",
            cooldownReason: "credential-rejected",
          }),
        }),
      ],
      { onEdit: () => (edited = true) },
      (container) => {
        expect(container.textContent).toContain("key rejected — rotate it in Edit")
        buttonNamed(container, "Rotate key").click()
        expect(edited).toBe(true)
      },
    )
  })

  test("a dead OAuth login leads with Reconnect beside the reason", () => {
    const oauth = { ...PROVIDER, connectFlow: "oauth" } as const
    const connected: string[] = []
    withMount(
      [account({ provider: "openai-oauth", status: "needs_reauth", label: "codex-1" })],
      { providerFor: () => oauth, onConnect: (row) => connected.push(row.label) },
      (container) => {
        expect(container.textContent).toContain("login lost")
        expect(container.textContent).toContain("Login expired")
        buttonNamed(container, "Reconnect").click()
        expect(connected).toEqual(["codex-1"])
      },
    )
  })

  test("a pinned surface and an egress proxy are on the card; an unpinned one is not invented", () => {
    withMount(
      [account({ dialect: "openai-responses", egressProxy: "eu-proxy" })],
      {},
      (container) => {
        expect(container.textContent).toContain("Dialectopenai-responses")
        expect(container.textContent).toContain("via eu-proxy")
      },
    )
    withMount([account({ dialect: null })], {}, (container) => {
      expect(container.textContent).not.toContain("Dialect")
    })
  })

  test("the Claude test confirmation names the account, not its uuid", async () => {
    const sdk = { ...PROVIDER, transport: "agent-sdk" } as const
    await withMount(
      [account({ label: "claude-max-3" })],
      { providerFor: () => sdk },
      async (container) => {
        buttonNamed(container, "Test now").click()
        await nextFrame()
        const input = container.querySelector<HTMLInputElement>('input[placeholder="model name"]')
        if (input === null) throw new Error("no model box")
        typeInto(input, "claude-sonnet-5-5")
        await nextFrame()
        const press = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
          (button) => button.textContent === "Test now",
        )
        // The panel's own press, ahead of the footer's in document order.
        press[0]?.click()
        await nextFrame()
        const dialog = document.body.querySelector("[role=dialog]")
        expect(dialog?.textContent).toContain("claude-max-3")
        expect(dialog?.textContent).not.toContain("acc-1")
      },
    )
  })

  test("Test now moves focus into the model box, and closing returns it to the press", async () => {
    await withMount([account({})], {}, async (container) => {
      const press = buttonNamed(container, "Test now")
      press.focus()
      press.click()
      await nextFrame()
      const input = container.querySelector<HTMLInputElement>('input[placeholder="model name"]')
      expect(input !== null && document.activeElement === input).toBe(true)
      buttonNamed(container, "Close test").click()
      await nextFrame()
      expect(document.activeElement === press).toBe(true)
    })
  })

  test("usage renders a dash while loading, never a zero", () => {
    withMount(
      [account({})],
      { usage: new Map([["acc-1", NO_USAGE]]), usageLoading: true },
      (container) => {
        expect(container.textContent).toContain("—")
        expect(container.textContent ?? "").not.toMatch(/\b0 req/)
      },
    )
  })

  test("missing from a truncated breakdown is a dash; listed in it is the figure", () => {
    const usage = new Map([["listed", { ...NO_USAGE, requests: 3, costMetered: 1.5 }]])
    withMount(
      [account({ id: "listed" }), account({ id: "cut" })],
      { usage, usageTruncated: true },
      (container) => {
        const cost = (id: string) =>
          container.querySelector(`[data-card-id="${id}"] [data-geometry="account-cost"]`)
            ?.textContent
        expect(cost("listed")).toContain("3 req / 7d")
        expect(cost("cut")).toBe("Usage · 7 days—")
      },
    )
  })

  test("a metered-only account shows metered and no notional; a subscription both", () => {
    const usage = new Map([["acc-1", { ...NO_USAGE, requests: 3, costMetered: 1.5 }]])
    withMount([account({})], { usage }, (container) => {
      // The spend period is stated, as the table's column header did.
      expect(container.querySelector("h4")?.textContent).toBe("Usage · 7 days")
      expect(container.textContent).toContain("$1.50")
      expect(container.textContent).not.toContain("notional")
    })
    withMount([account({ billing: "subscription" })], { usage }, (container) => {
      expect(container.textContent).toContain("$0.00 notional")
    })
  })

  test("the selected card is marked and survives a prop-only refresh", async () => {
    const [selectedId, setSelectedId] = createSignal<string | null>("acc-2")
    const [accounts, setAccounts] = createSignal([
      account({ id: "acc-1" }),
      account({ id: "acc-2" }),
    ])
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <QueryClientProvider client={new QueryClient()}>
          <AccountCards {...DEFAULTS} accounts={accounts()} selectedId={selectedId()} />
        </QueryClientProvider>
      ),
      container,
    )
    try {
      const selected = () =>
        [...container.querySelectorAll("li[data-selected='true']")].map(
          (item) => item.querySelector("article")?.dataset.cardId,
        )
      expect(selected()).toEqual(["acc-2"])
      const card = container.querySelector("article[data-card-id='acc-2']")
      setAccounts([account({ id: "acc-1" }), account({ id: "acc-2", label: "updated" })])
      // Solid 2 applies the prop write on a microtask; the read below is the point of the test.
      await nextFrame()
      expect(selected()).toEqual(["acc-2"])
      expect(container.querySelector("article[data-card-id='acc-2']") === card).toBe(true)
      expect(card?.querySelector("h3")?.textContent).toBe("updated")
      setSelectedId(null)
      await nextFrame()
      expect(selected()).toEqual([])
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a refetch recreates no card: an open menu and a typed model survive, the figures update", async () => {
    const [usage, setUsage] = createSignal<ReadonlyMap<string, UsageRowSummary>>(new Map())
    const [accounts, setAccounts] = createSignal<readonly AccountView[]>([account({})])
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <QueryClientProvider client={new QueryClient()}>
          <AccountCards {...DEFAULTS} accounts={accounts()} usage={usage()} />
        </QueryClientProvider>
      ),
      container,
    )
    try {
      const card = container.querySelector("article")
      if (card === null) throw new Error("card missing")
      buttonNamed(card, "Test now").click()
      await nextFrame()
      const input = card.querySelector<HTMLInputElement>('input[placeholder="model name"]')
      if (input === null) throw new Error("model input missing")
      typeInto(input, "claude-x")
      await openMenu(card)
      const focused = document.activeElement
      expect(focused?.getAttribute("role")).toBe("menuitem")

      setUsage(new Map([["acc-1", { ...NO_USAGE, requests: 4321 }]]))
      setAccounts([account({ label: "prod-claude-renamed" })])
      // Solid 2 applies both writes on a microtask; the assertions below are what the poll is
      // supposed to survive, so they read after the frame has landed.
      await nextFrame()

      // The focused item is the same button, and the arrows still move from it.
      expect(document.activeElement === focused).toBe(true)
      focused?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
      await nextFrame()
      const menuItems = [...card.querySelectorAll("[role=menuitem]")]
      expect(document.activeElement === menuItems[1]).toBe(true)

      expect(container.querySelector("article") === card).toBe(true)
      expect(input.value).toBe("claude-x")
      expect(card.querySelector("[role=menu]")).not.toBeNull()
      expect(card.textContent).toContain("4.3k req")
      expect(card.querySelector("h3")?.textContent).toBe("prod-claude-renamed")
    } finally {
      dispose()
      container.remove()
    }
  })
})
